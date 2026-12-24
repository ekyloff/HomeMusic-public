import { useDesktop } from '../lib/desktop';
import { imageUrl } from '../lib/img';
import { useListen } from '../lib/listen';
import { useDocumentVisible } from '../lib/visibility';

const DRIFTS = ['hm-drift-a', 'hm-drift-b', 'hm-drift-c'] as const;
const place = (i: number, paused: boolean) => ({
  left: ['-20%', '35%', '10%'][i], top: ['-15%', '5%', '40%'][i],
  animation: `${DRIFTS[i]} ${[34, 41, 47][i]}s ease-in-out infinite alternate`,
  animationPlayState: paused ? ('paused' as const) : ('running' as const),
});

/** Ambient cover backdrop behind the full player. Mobile renders a single static blurred layer to avoid
 * continuous 3-layer 64px blur GPU recompositing; desktop pauses the drift animation whenever playback pauses or the tab hides. */
export function PlayerLight({ cover }: { cover: string | null | undefined }) {
  const desktop = useDesktop();
  const playing = useListen((s) => s.phase === 'playing');
  const visible = useDocumentVisible();
  const src = cover ? imageUrl(cover) : null;
  if (!src) return null;
  const paused = !playing || !visible;
  return (
    <div aria-hidden="true" className="pointer-events-none fixed inset-0 -z-10 overflow-hidden">
      <div className="absolute inset-0 saturate-150">
        {desktop ? (
          DRIFTS.map((name, i) => (
            <img key={name} src={src} alt="" className="absolute h-[85%] w-[85%] rounded-full object-cover opacity-45 blur-3xl motion-reduce:!animate-none" style={place(i, paused)} />
          ))
        ) : (
          <img src={src} alt="" className="absolute -inset-[12%] h-[124%] w-[124%] object-cover opacity-40 blur-2xl" />
        )}
      </div>
      <div className="absolute inset-0 bg-bg/40" />
    </div>
  );
}
