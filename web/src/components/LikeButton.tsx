import { useEffect, useState } from 'react';
import type { FavoriteType } from '../api/types';
import { markLikePending, toggleLike, useLiked } from '../lib/stars';
import { IconButton, cx } from './ui';

/** Typed favorite toggle. A catalog track may download after ♥; saving a catalog album starts a full download.
 * `pending` is a legacy hint; an explicit own unlike always overrides it. */
export function LikeButton({
  trackId,
  songId,
  refId,
  pending,
  title,
  size = 20,
  className,
  targetType = 'track',
  ndId,
  data,
}: {
  trackId?: number | null;
  songId?: string | null;
  refId?: string | null;
  pending?: boolean;
  title: string;
  size?: number;
  className?: string;
  targetType?: FavoriteType;
  ndId?: string | null;
  data?: Record<string, unknown>;
}) {
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (targetType === 'track' && pending && refId && !songId) markLikePending(refId);
  }, [pending, refId, songId, targetType]);
  const target = { targetType, trackId, ndId, songId, ref: refId, data };
  const liked = useLiked(target);
  if (!trackId && !songId && !ndId && !refId) return null;
  return (
    <IconButton
      icon="heart"
      filled={liked}
      size={size}
      aria-pressed={liked}
      label={liked ? `Убрать «${title}» из любимого` : `«${title}» — в любимое`}
      disabled={busy}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={async (e) => {
        e.stopPropagation();
        setBusy(true);
        try { await toggleLike(target); } finally { setBusy(false); }
      }}
      className={cx(liked ? '!text-accent' : 'text-muted hover:text-fg', className)}
    />
  );
}
