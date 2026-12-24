import { useState } from 'react';
import { api } from '../api/client';
import type { AdminUserDetailOut, UserRole } from '../api/types';
import { effectiveRole, ROLE_FULL_LABELS } from '../lib/permissions';
import { useHubQuery } from '../lib/query';
import { forgetSnapshots, queryClient } from '../lib/queryClient';
import { qk } from '../lib/queryKeys';
import { useSession } from '../lib/session';
import { attempt, toast } from '../lib/ui';
import { QuotaMetersList } from './QuotaMeters';
import { Button, ErrorState, Segmented, Sheet, SkeletonRows, cx } from './ui';

export type ParsedQuota = { ok: true; value: number | null } | { ok: false };

/** Parse an integer quota input (`quota_tracks`, `quota_upload_files`). Empty string clears override (`null`). */
export function parseIntQuota(raw: string, max: number): ParsedQuota {
  return parseRangeIntQuota(raw, 0, max);
}

/** Parse a bounded integer quota input (e.g. `quota_tg_share_tracks` in `5..100`). Empty string clears override (`null`). */
export function parseRangeIntQuota(raw: string, min: number, max: number): ParsedQuota {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (!/^\d+$/.test(trimmed)) return { ok: false };
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < min || n > max) return { ok: false };
  return { ok: true, value: n };
}

/** Parse a float GB quota input (`quota_download_gb`, `quota_upload_gb`). Preserves decimals like `0.5` or `1.5`. */
export function parseFloatQuota(raw: string, max: number): ParsedQuota {
  const trimmed = raw.trim().replace(',', '.');
  if (!trimmed) return { ok: true, value: null };
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return { ok: false };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0 || n > max) return { ok: false };
  return { ok: true, value: Math.round(n * 100) / 100 };
}

function syncUserCaches(userId: number, updated: AdminUserDetailOut) {
  queryClient.setQueryData(qk.system.adminUser(userId), updated);
  forgetSnapshots(['social:users', 'social:map']);
  void queryClient.invalidateQueries({ queryKey: qk.social.users() });
  void queryClient.invalidateQueries({ queryKey: qk.social.profile(userId) });
  void queryClient.invalidateQueries({ queryKey: qk.social.profile('me') });
  void queryClient.invalidateQueries({ queryKey: qk.system.adminUsers() });
}

/**
 * Reusable Role + Telegram-style Moderator Permission Switches + Immich Quota editor
 * (inspired by `seerr` `PermissionEdit`, `element-web` member inspector, and `immich` quotas).
 */
export function UserAccessEditor({
  u,
  onUpdated,
  compact,
}: {
  u: AdminUserDetailOut;
  onUpdated?: (next: AdminUserDetailOut) => void;
  compact?: boolean;
}) {
  const { me, refresh: refreshSession } = useSession();
  const isSelf = u.id === me.id;
  const [role, setRole] = useState<UserRole>(effectiveRole(u));
  const [perms, setPerms] = useState<string[]>(() => [...(u.permissions ?? [])]);
  const [editQuotas, setEditQuotas] = useState(false);
  const [qTracks, setQTracks] = useState(() => (u.quotas?.overrides.quota_tracks != null ? String(u.quotas.overrides.quota_tracks) : ''));
  const [qDlGb, setQDlGb] = useState(() => (u.quotas?.overrides.quota_download_gb != null ? String(u.quotas.overrides.quota_download_gb) : ''));
  const [qUpGb, setQUpGb] = useState(() => (u.quotas?.overrides.quota_upload_gb != null ? String(u.quotas.overrides.quota_upload_gb) : ''));
  const [qUpFiles, setQUpFiles] = useState(() => (u.quotas?.overrides.quota_upload_files != null ? String(u.quotas.overrides.quota_upload_files) : ''));
  const [qTgTracks, setQTgTracks] = useState(() => (u.quotas?.overrides.quota_tg_share_tracks != null ? String(u.quotas.overrides.quota_tg_share_tracks) : ''));
  const [saving, setSaving] = useState(false);

  const specs = u.available_permissions ?? [];

  const handleRoleChange = (nextRole: UserRole) => {
    setRole(nextRole);
    if (nextRole === 'moderator' && perms.length === 0 && specs.length > 0) {
      setPerms(specs.filter((sp) => sp.default_for_moderator).map((sp) => sp.key));
    }
  };

  const togglePerm = (key: string) => {
    setPerms((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
  };

  const saveAccess = async () => {
    if (u.id == null) return;
    let quotasPayload: {
      quota_tracks: number | null;
      quota_download_gb: number | null;
      quota_upload_gb: number | null;
      quota_upload_files: number | null;
      quota_tg_share_tracks: number | null;
    } | null = null;

    if (editQuotas) {
      const tracks = parseIntQuota(qTracks, 500_000);
      const dlGb = parseFloatQuota(qDlGb, 5000);
      const upGb = parseFloatQuota(qUpGb, 1000);
      const upFiles = parseIntQuota(qUpFiles, 100_000);
      const tgTracks = parseRangeIntQuota(qTgTracks, 5, 100);
      if (!tracks.ok || !dlGb.ok || !upGb.ok || !upFiles.ok || !tgTracks.ok) {
        toast('Проверьте значения лимитов: в Telegram допустимо от 5 до 100 треков, остальные числа неотрицательные', 'error');
        return;
      }
      quotasPayload = {
        quota_tracks: tracks.value,
        quota_download_gb: dlGb.value,
        quota_upload_gb: upGb.value,
        quota_upload_files: upFiles.value,
        quota_tg_share_tracks: tgTracks.value,
      };
    }

    setSaving(true);
    const updated = await attempt(
      () =>
        api.adminSetUserAccess(u.id!, {
          role,
          permissions: role === 'moderator' ? perms : null,
          quotas: quotasPayload,
        }),
      'Права и квоты сохранены',
    );
    setSaving(false);
    if (updated) {
      setRole(effectiveRole(updated));
      setPerms([...(updated.permissions ?? [])]);
      const ov = updated.quotas?.overrides;
      setQTracks(ov?.quota_tracks != null ? String(ov.quota_tracks) : '');
      setQDlGb(ov?.quota_download_gb != null ? String(ov.quota_download_gb) : '');
      setQUpGb(ov?.quota_upload_gb != null ? String(ov.quota_upload_gb) : '');
      setQUpFiles(ov?.quota_upload_files != null ? String(ov.quota_upload_files) : '');
      setQTgTracks(ov?.quota_tg_share_tracks != null ? String(ov.quota_tg_share_tracks) : '');
      syncUserCaches(u.id, updated);
      if (isSelf) {
        void queryClient.invalidateQueries({ queryKey: qk.system.telegram() });
        void refreshSession();
      }
      onUpdated?.(updated);
    }
  };

  const q = u.quotas;

  return (
    <div className={cx('space-y-4', !compact && 'rounded-2xl border border-line/60 bg-surface/80 p-4 sm:p-5')}>
      {/* Role selector */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="text-sm font-semibold">Роль в сервисе</div>
          <div className="text-xs text-muted">
            {isSelf
              ? `${ROLE_FULL_LABELS[effectiveRole(u)]} (это вы — снять роль с себя нельзя)`
              : role === 'admin'
                ? 'Полный доступ ко всем настройкам и управлению сервером'
                : role === 'moderator'
                  ? 'Гибкий набор прав, выбранный ниже'
                  : 'Обычный слушатель со стандартными лимитами'}
          </div>
        </div>
        {!isSelf && (
          <Segmented<UserRole>
            label="Роль пользователя"
            value={role}
            onChange={handleRoleChange}
            options={[
              { value: 'user', label: 'Участник' },
              { value: 'moderator', label: 'Модератор' },
              { value: 'admin', label: 'Админ' },
            ]}
          />
        )}
      </div>

      {/* Telegram-style granular moderator switches */}
      {role === 'moderator' && !isSelf && specs.length > 0 && (
        <div className="border-t border-line/50 pt-3.5">
          <div className="mb-1.5 flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-accent">
              Права модератора
            </span>
            <span className="text-xs tabular-nums text-muted">
              {perms.length} из {specs.length}
            </span>
          </div>
          <ul className="divide-y divide-line/40">
            {specs.map((sp) => {
              const on = perms.includes(sp.key);
              return (
                <li key={sp.key}>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={on}
                    onClick={() => togglePerm(sp.key)}
                    className="flex w-full items-center gap-3 py-2.5 text-left transition hover:opacity-90"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium">{sp.title}</span>
                      <span className="block text-xs text-muted">{sp.description}</span>
                    </span>
                    <span className={cx('relative h-6 w-10 shrink-0 rounded-full transition-colors', on ? 'bg-accent' : 'bg-fg/20')}>
                      <span className={cx('absolute top-0.5 h-5 w-5 rounded-full bg-bg transition-[left]', on ? 'left-[18px]' : 'left-0.5')} />
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/* Immich-style Quota bars & optional overrides */}
      {q && (
        <div className="space-y-3 border-t border-line/50 pt-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold uppercase tracking-wider text-muted">
              Квоты и хранилище
            </span>
            <button
              type="button"
              onClick={() => setEditQuotas((v) => !v)}
              className="text-xs font-semibold text-accent hover:underline"
            >
              {editQuotas ? 'Скрыть лимиты' : 'Изменить лимиты'}
            </button>
          </div>
          <QuotaMetersList q={q} compact />
          {editQuotas && (
            <div className="grid grid-cols-2 gap-2.5 pt-1 text-xs">
              <label className="space-y-1">
                <span className="block text-muted">Треков (0 = безлимит)</span>
                <input
                  type="number"
                  min={0}
                  step={1}
                  className="input h-9 text-sm"
                  placeholder="по умолчанию"
                  value={qTracks}
                  onChange={(e) => setQTracks(e.target.value)}
                />
              </label>
              <label className="space-y-1">
                <span className="block text-muted">Скачиваний (ГБ)</span>
                <input
                  type="number"
                  min={0}
                  step="any"
                  className="input h-9 text-sm"
                  placeholder="по умолчанию"
                  value={qDlGb}
                  onChange={(e) => setQDlGb(e.target.value)}
                />
              </label>
              <label className="space-y-1">
                <span className="block text-muted">Свои загрузки (ГБ)</span>
                <input
                  type="number"
                  min={0}
                  step="any"
                  className="input h-9 text-sm"
                  placeholder="по умолчанию"
                  value={qUpGb}
                  onChange={(e) => setQUpGb(e.target.value)}
                />
              </label>
              <label className="space-y-1">
                <span className="block text-muted">Свои загрузки (файлов)</span>
                <input
                  type="number"
                  min={0}
                  step={1}
                  className="input h-9 text-sm"
                  placeholder="по умолчанию"
                  value={qUpFiles}
                  onChange={(e) => setQUpFiles(e.target.value)}
                />
              </label>
              <label className="col-span-2 space-y-1">
                <span className="block text-muted">Отправка в Telegram за раз (5–100 треков, сейчас {q.tg_share_tracks_limit ?? 10})</span>
                <input
                  type="number"
                  min={5}
                  max={100}
                  step={1}
                  className="input h-9 text-sm"
                  placeholder="по умолчанию для роли"
                  value={qTgTracks}
                  onChange={(e) => setQTgTracks(e.target.value)}
                />
              </label>
            </div>
          )}
        </div>
      )}

      {(!isSelf || editQuotas) && (
        <div className="flex justify-end pt-1">
          <Button variant="primary" small busy={saving} onClick={() => void saveAccess()}>
            Сохранить изменения
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * Instant 1-click admin drawer/sheet for editing any user's role, Telegram permissions, and quotas
 * directly from `/users` or `/user/:id` without losing context.
 */
export function UserAccessSheet({
  userId,
  username,
  onClose,
  onUpdated,
}: {
  userId: number | null;
  username?: string;
  onClose: () => void;
  onUpdated?: (next: AdminUserDetailOut) => void;
}) {
  const res = useHubQuery({
    queryKey: userId != null ? qk.system.adminUser(userId) : ['system', 'admin-user', 'none'],
    queryFn: (s) => api.adminUser(userId!, s),
    enabled: userId != null,
  });

  return (
    <Sheet
      open={userId != null}
      onClose={onClose}
      wide
      title={username ? `Права и квоты — ${username}` : 'Права и квоты'}
    >
      {res.loading && !res.data ? (
        <SkeletonRows n={4} />
      ) : res.error || !res.data ? (
        <ErrorState text={res.error ?? 'Не удалось загрузить пользователя'} onRetry={() => res.reload()} />
      ) : (
        <UserAccessEditor
          key={res.data.id ?? 'none'}
          u={res.data}
          compact
          onUpdated={(next) => {
            res.setData(next);
            onUpdated?.(next);
            onClose();
          }}
        />
      )}
    </Sheet>
  );
}
