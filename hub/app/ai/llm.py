"""OpenAI-compatible LLM client: OpenRouter by default, any `base_url` + `model` works.

Structured output is obtained by a forced tool call. Providers that ignore tool calling (some local models) get two
fallbacks: `response_format=json_schema`, then a plain "return only JSON" instruction with the first JSON object
extracted from the text. The working mode is remembered per (base_url, model) so later calls skip failed attempts.

The openai SDK talks through a legacy `httpx.AsyncClient` (accepted by the SDK), so the outbound proxy can be mounted
the same way as in `app.net` and tests can mock the endpoint with respx.
"""

from __future__ import annotations

import json
import logging
import time
from typing import Any, Literal
from urllib.parse import urlparse

import httpx
import openai
from openai import AsyncOpenAI
from pydantic import BaseModel

from app import checks
from app.ai import gpu_arbiter
from app.config import Settings, get_settings
from app.errors import EXTERNAL_ERRORS, ExternalError
from app.outbound import RoutingTransport

log = logging.getLogger(__name__)

OPENROUTER_HEADERS = {"HTTP-Referer": "https://github.com/homemusic", "X-Title": "HomeMusic"}
_LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1", "host.docker.internal", "ollama"}
OLLAMA_PORT = 11434

Mode = Literal["tools", "json_schema", "plain"]
_MODES: tuple[Mode, ...] = ("tools", "json_schema", "plain")
# (base_url, model) -> first mode that is known to work; shared by all clients in the process
_mode_cache: dict[tuple[str, str], Mode] = {}


class LLMUsage(BaseModel):
    tokens_in: int = 0
    tokens_out: int = 0
    cost_usd: float = 0

    def __add__(self, other: LLMUsage) -> LLMUsage:
        return LLMUsage(
            tokens_in=self.tokens_in + other.tokens_in,
            tokens_out=self.tokens_out + other.tokens_out,
            cost_usd=round(self.cost_usd + other.cost_usd, 8),
        )


def usage_of(resp: Any, settings: Settings | None = None) -> LLMUsage:
    """Tokens and cost of one completion: OpenRouter reports the real cost (usage.include), else the configured price."""
    u = getattr(resp, "usage", None)
    if u is None:
        return LLMUsage()
    settings = settings or get_settings()
    t_in = int(getattr(u, "prompt_tokens", 0) or 0)
    t_out = int(getattr(u, "completion_tokens", 0) or 0)
    cost = (getattr(u, "model_extra", None) or {}).get("cost")
    if not isinstance(cost, (int, float)):
        cost = t_in * settings.llm_price_in / 1e6 + t_out * settings.llm_price_out / 1e6
    return LLMUsage(tokens_in=t_in, tokens_out=t_out, cost_usd=round(float(cost), 8))


class LLMError(ExternalError):
    """The model could not be called or did not return usable structured output."""


class LLMTruncatedError(LLMError):
    """The model ran out of its output budget (a reasoning model spends it thinking): the caller may ask again with
    a larger one. `usage`: what the cut-off call cost."""

    def __init__(self, usage: LLMUsage) -> None:
        super().__init__("Ответ модели обрезан (лимит токенов)")
        self.usage = usage


class _ModeUnsupported(Exception):
    """This structured-output mode does not work with the provider; try the next one."""


def _host(url: str) -> str:
    return (urlparse(url).hostname or "").lower()


def is_openrouter(base_url: str) -> bool:
    return _host(base_url).endswith("openrouter.ai")


def completion_limit(base_url: str, limit: int) -> dict[str, int]:
    """The cap on one answer, as the server wants it named: OpenAI's own API takes `max_completion_tokens` (its
    newer models reject `max_tokens`); OpenRouter, Ollama and the other compatible servers take `max_tokens`."""
    return {"max_completion_tokens" if _host(base_url) == "api.openai.com" else "max_tokens": limit}


def is_local(base_url: str) -> bool:
    """A local OpenAI-compatible server (Ollama and friends) that needs no API key."""
    p = urlparse(base_url)
    return (p.hostname or "").lower() in _LOCAL_HOSTS or p.port == OLLAMA_PORT


def configured(settings: Settings | None = None) -> bool:
    s = settings or get_settings()
    return bool(s.llm_api_key.strip()) or (bool(s.llm_base_url) and is_local(s.llm_base_url))


def lyrics_config(settings: Settings | None = None) -> tuple[str, str, str, float]:
    """Effective `(base_url, api_key, model, timeout_s)` for lyrics translation (LYRICS_LLM_* -> LLM_* fallback)."""
    s = settings or get_settings()
    base_url = (s.lyrics_llm_base_url.strip() or s.llm_base_url).rstrip("/")
    api_key = s.lyrics_llm_api_key.strip() if s.lyrics_llm_base_url.strip() else s.llm_api_key.strip()
    model = s.lyrics_llm_model.strip() or s.llm_model
    timeout_s = s.lyrics_llm_timeout_s if s.lyrics_llm_base_url.strip() or s.lyrics_llm_model.strip() else s.llm_timeout_s
    return base_url, api_key, model, timeout_s


def lyrics_configured(settings: Settings | None = None) -> bool:
    base_url, api_key, model, _ = lyrics_config(settings)
    if not model:
        return False
    return bool(api_key) or (bool(base_url) and is_local(base_url))


def ollama_origin(base_url: str) -> str:
    """Strip `/v1` suffix from an Ollama OpenAI-compatible URL to reach native `/api/*` endpoints."""
    p = urlparse(base_url)
    return f"{p.scheme}://{p.netloc}" if p.scheme and p.netloc else base_url.rstrip("/")


async def ollama_ps(base_url: str) -> list[dict[str, object]] | None:
    """Running Ollama models from `GET /api/ps`, or None if unreachable / not Ollama."""
    if not is_local(base_url):
        return None
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(5.0, connect=3.0)) as client:
            r = await client.get(f"{ollama_origin(base_url)}/api/ps")
            if r.status_code != 200:
                return None
            data = r.json()
            models = data.get("models") if isinstance(data, dict) else None
            return [m for m in models if isinstance(m, dict)] if isinstance(models, list) else []
    except (httpx.HTTPError, ValueError):
        return None


async def ollama_vram_mb(base_url: str) -> int:
    """Total VRAM currently held by Ollama models (MiB), or 0 if idle / unreachable."""
    models = await ollama_ps(base_url)
    if not models:
        return 0
    total_bytes = 0
    for m in models:
        raw = m.get("size_vram")
        if isinstance(raw, (int, float)):
            total_bytes += int(raw)
    return total_bytes >> 20


async def ollama_has_model(base_url: str, model: str) -> bool | None:
    """True if `model` is pulled in Ollama (`GET /api/tags`), False if missing, None if Ollama unreachable."""
    if not is_local(base_url):
        return True
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(5.0, connect=3.0)) as client:
            r = await client.get(f"{ollama_origin(base_url)}/api/tags")
            if r.status_code != 200:
                return None
            data = r.json()
            models = data.get("models") if isinstance(data, dict) else None
            if not isinstance(models, list):
                return False
            want = model.strip().lower()
            want_latest = want if ":" in want else f"{want}:latest"
            for m in models:
                if not isinstance(m, dict):
                    continue
                name = str(m.get("name") or m.get("model") or "").strip().lower()
                if name in (want, want_latest):
                    return True
            return False
    except (httpx.HTTPError, ValueError):
        return None


async def unload_ollama(base_url: str, model: str) -> bool:
    """Ask Ollama to immediately evict `model` from VRAM (`keep_alive: 0`)."""
    if not is_local(base_url) or not model:
        return False
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(10.0, connect=3.0)) as client:
            r = await client.post(
                f"{ollama_origin(base_url)}/api/generate",
                json={"model": model, "prompt": "", "keep_alive": 0},
            )
            return r.status_code == 200
    except httpx.HTTPError:
        return False


def extract_json_object(text: str) -> dict | None:
    """First JSON object found in `text` (handles ```json fences and prose around it)."""
    if not text:
        return None
    dec = json.JSONDecoder()
    pos = text.find("{")
    while pos != -1:
        try:
            obj, _ = dec.raw_decode(text, pos)
        except json.JSONDecodeError:
            pos = text.find("{", pos + 1)
            continue
        if isinstance(obj, dict):
            return obj
        pos = text.find("{", pos + 1)
    return None


def _parse_arguments(raw: Any) -> dict | None:
    if isinstance(raw, dict):
        return raw
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        obj = json.loads(raw)
    except json.JSONDecodeError:
        return extract_json_object(raw)
    return obj if isinstance(obj, dict) else None


class LLMClient:
    def __init__(
        self,
        settings: Settings | None = None,
        *,
        base_url: str | None = None,
        api_key: str | None = None,
        model: str | None = None,
        timeout_s: float | None = None,
    ) -> None:
        self.settings = s = settings or get_settings()
        self.base_url = (base_url if base_url is not None else s.llm_base_url).rstrip("/")
        self.model = model if model is not None else s.llm_model
        key = (api_key if api_key is not None else s.llm_api_key).strip() or "not-needed"
        timeout = timeout_s if timeout_s is not None else s.llm_timeout_s

        self._http = httpx.AsyncClient(
            timeout=httpx.Timeout(timeout, connect=15),
            transport=RoutingTransport(),
            follow_redirects=True,
        )
        self._client = AsyncOpenAI(
            base_url=self.base_url,
            api_key=key,
            timeout=timeout,
            max_retries=2,
            http_client=self._http,
            default_headers=OPENROUTER_HEADERS if is_openrouter(self.base_url) else None,
        )

    async def aclose(self) -> None:
        await self._client.close()
        await self._http.aclose()

    async def __aenter__(self) -> LLMClient:
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.aclose()

    # ------------------------------------------------------------------ public API

    async def call_tool(
        self,
        *,
        system: str,
        user_content: list[dict] | str,
        tool_name: str,
        tool_description: str,
        parameters: dict,
        max_tokens: int = 4000,
    ) -> tuple[dict, LLMUsage]:
        """Force the model to "call" `tool_name` and return its parsed JSON arguments plus token usage/cost."""
        if not configured(self.settings):
            raise LLMError("ИИ не настроен: задайте LLM_API_KEY (или локальный LLM_BASE_URL) в .env")
        key = (self.base_url, self.model)
        start = _MODES.index(_mode_cache.get(key, "tools"))
        usage = LLMUsage()
        last_err: Exception | None = None
        only_rejections = True  # remember a downgrade only when the server rejected the request outright
        for mode in _MODES[start:]:
            try:
                result, u = await self._call_mode(mode, system, user_content, tool_name, tool_description,
                                                  parameters, max_tokens)
            except _ModeUnsupported as e:
                soft_usage = getattr(e, "usage", None)
                if soft_usage is not None:  # the model answered, just without usable JSON (may be a one-off)
                    usage = usage + soft_usage
                    only_rejections = False
                log.info("llm %s: mode %s unsupported (%s), trying the next one", self.model, mode, e)
                last_err = e
                continue
            usage = usage + u
            if only_rejections and _mode_cache.get(key) != mode:
                _mode_cache[key] = mode
            log.info(
                "llm %s tool=%s mode=%s tokens_in=%d tokens_out=%d cost=$%.6f",
                self.model, tool_name, mode, usage.tokens_in, usage.tokens_out, usage.cost_usd,
            )
            return result, usage
        raise LLMError(f"Модель не вернула структурированный ответ: {last_err}")

    # ------------------------------------------------------------------ internals

    def _usage(self, resp: Any) -> LLMUsage:
        return usage_of(resp, self.settings)

    async def _create(self, **kwargs: Any) -> Any:
        """A request to the model, its result noted for «Проверка сервисов» (a mode the server does not take is not
        the server away: not noted)."""

        t0 = time.monotonic()
        try:
            got = await self._request(**kwargs)
        except _ModeUnsupported:
            raise
        except (openai.OpenAIError, *EXTERNAL_ERRORS, ValueError) as e:
            checks.note("llm.api", False, checks.error_words(e), int((time.monotonic() - t0) * 1000))
            raise
        checks.note("llm.api", True, self.model, int((time.monotonic() - t0) * 1000))
        return got

    async def _request(self, **kwargs: Any) -> Any:
        extra_body: dict[str, Any] = {}
        if is_openrouter(self.base_url):
            extra_body["usage"] = {"include": True}
        effort = self.settings.llm_reasoning_effort.strip()
        if effort:
            extra_body["reasoning_effort"] = effort
        try:
            # no `temperature`: the newer models refuse it (HTTP 400), and the answers are held to a tool's or a
            # schema's shape anyway
            async with gpu_arbiter.for_ollama(self.base_url, self.model):
                return await self._client.chat.completions.create(
                    model=self.model, extra_body=extra_body or None, **kwargs
                )
        except (openai.BadRequestError, openai.NotFoundError, openai.UnprocessableEntityError) as e:
            # typical answers of servers that do not implement tools / json_schema
            raise _ModeUnsupported(f"HTTP {e.status_code}: {_short(e)}") from e
        except openai.AuthenticationError as e:
            raise LLMError("Неверный LLM_API_KEY или нет доступа к модели") from e
        except openai.PermissionDeniedError as e:
            raise LLMError(f"Провайдер ИИ отказал в доступе: {_short(e)}") from e
        except openai.RateLimitError as e:
            raise LLMError("Провайдер ИИ ограничил частоту запросов, попробуйте позже") from e
        except openai.APITimeoutError as e:
            raise LLMError("Провайдер ИИ не ответил вовремя") from e
        except openai.APIConnectionError as e:
            raise LLMError(f"Нет связи с провайдером ИИ: {e}") from e
        except openai.APIStatusError as e:
            raise LLMError(f"Ошибка провайдера ИИ (HTTP {e.status_code}): {_short(e)}") from e

    async def _call_mode(
        self,
        mode: Mode,
        system: str,
        user_content: list[dict] | str,
        tool_name: str,
        tool_description: str,
        parameters: dict,
        max_tokens: int,
    ) -> tuple[dict, LLMUsage]:
        messages: list[dict] = [{"role": "system", "content": system}, {"role": "user", "content": user_content}]
        kwargs: dict[str, Any] = {"messages": messages, **completion_limit(self.base_url, max_tokens)}
        if mode == "tools":
            kwargs["tools"] = [{
                "type": "function",
                "function": {"name": tool_name, "description": tool_description, "parameters": parameters},
            }]
            kwargs["tool_choice"] = {"type": "function", "function": {"name": tool_name}}
        elif mode == "json_schema":
            kwargs["response_format"] = {
                "type": "json_schema",
                "json_schema": {"name": tool_name, "description": tool_description, "schema": parameters,
                                "strict": False},
            }
        else:
            messages[0] = {"role": "system", "content": system + _plain_json_instruction(tool_description, parameters)}

        resp = await self._create(**kwargs)
        usage = self._usage(resp)
        choice = resp.choices[0] if getattr(resp, "choices", None) else None
        msg = choice.message if choice else None
        if msg is None:
            raise _with_usage(_ModeUnsupported("empty response"), usage)

        for call in msg.tool_calls or []:
            fn = getattr(call, "function", None)
            if fn is not None and (fn.name == tool_name or len(msg.tool_calls or []) == 1):
                args = _parse_arguments(fn.arguments)
                if args is not None:
                    return args, usage
        # no (usable) tool call: many servers answer with the JSON in the text instead
        args = extract_json_object(msg.content or "")
        # a local model may write the call itself into the text: {"name": <the tool>, "arguments": {...}}
        if args is not None and args.get("name") == tool_name and "arguments" in args:
            args = _parse_arguments(args["arguments"])
        if args is not None:
            return args, usage
        if choice is not None and choice.finish_reason == "length":
            raise LLMTruncatedError(usage)
        raise _with_usage(_ModeUnsupported(f"no JSON in the answer: {(msg.content or '')[:120]!r}"), usage)


def _with_usage(e: _ModeUnsupported, usage: LLMUsage) -> _ModeUnsupported:
    e.usage = usage  # type: ignore[attr-defined]
    return e


def _short(e: openai.APIStatusError) -> str:
    body = e.body
    if isinstance(body, dict):
        err = body.get("error", body)
        if isinstance(err, dict) and err.get("message"):
            return str(err["message"])[:300]
    return str(e)[:300]


def _plain_json_instruction(tool_description: str, parameters: dict) -> str:
    return (
        "\n\n# Output format\n"
        f"Task of the answer: {tool_description}\n"
        "Respond with ONLY one JSON object (no prose, no markdown fences) that matches this JSON Schema:\n"
        f"{json.dumps(parameters, ensure_ascii=False)}"
    )
