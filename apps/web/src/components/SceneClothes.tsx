import { useMutation } from '@tanstack/react-query';
import { bodyOf, showsClothes, type ProjectDetail } from '@studio/shared';
import { api } from '../api';
import { ErrorText } from './ui';

/**
 * What each character wears in a scene, as one of their library pictures. All shots of the scene
 * use it, so the look can't drift. Shows only who has something to choose.
 */
export function SceneClothes({
  detail,
  part,
  name,
  onSaved,
}: {
  detail: ProjectDetail;
  part: string;
  name: string;
  onSaved: () => Promise<unknown>;
}) {
  const looks = detail.parts.find((p) => p.title === part)?.looks ?? [];
  const mine = detail.shots.filter((s) => s.part === part);
  const pick = useMutation({
    mutationFn: (b: { asset_id: string; picture: string }) =>
      api.setSceneLook(detail.project.id, { part, ...b }),
    onSettled: onSaved,
  });
  const rows = detail.assets
    .filter((a) => showsClothes(a, detail.assets))
    .map((a) => {
      const look = looks.find((l) => l.asset_id === a.asset_id);
      const used = [
        ...new Set(
          mine.flatMap((s) =>
            s.refs.filter((r) => r.asset_id === a.asset_id).map((r) => r.picture ?? ''),
          ),
        ),
      ];
      // A picture that is gone from the library was no choice.
      const chosen =
        look?.picture && !a.views.some((v) => v.name === look.picture)
          ? null
          : (look?.picture ?? null);
      return { a, look, used, chosen };
    })
    .filter((x) => x.look || (x.used.length > 0 && x.a.views.length > 0));
  if (!rows.length) return null;
  return (
    <div className="flex flex-col gap-2.5 rounded-lg border border-line px-3.5 py-3">
      <div className="flex flex-col gap-0.5">
        <h3 className="m-0 text-sm font-medium">Clothes in {name}</h3>
        <p className="m-0 text-[13px] text-muted">
          Every shot of the scene uses the picture you choose. Prompts and takes stay as they are.
        </p>
      </div>
      {rows.map(({ a, look, used, chosen }) => {
        const who = bodyOf(a, detail.assets);
        return (
          <div key={a.asset_id} className="flex flex-col gap-1">
            {chosen === null && look?.story && (
              <span role="status" className="text-sm text-warn">
                The story has {a.name} in “{look.story}”, which the picture doesn’t show.
              </span>
            )}
            {chosen === null && !look?.story && used.length > 1 && (
              <span role="status" className="text-sm text-warn">
                The shots of this scene use different pictures of {a.name}.
              </span>
            )}
            <label className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
              <span className="min-w-[120px]">{a.name}</span>
              <select
                value={chosen ?? '?'}
                disabled={pick.isPending}
                onChange={(e) => pick.mutate({ asset_id: a.asset_id, picture: e.target.value })}
                className="min-h-11 rounded-lg border border-line bg-[#232532] px-3 text-sm text-ink"
              >
                {chosen === null && (
                  <option value="?" disabled>
                    Choose a picture
                  </option>
                )}
                <option value="">Usual picture</option>
                {a.views.map((v) => (
                  <option key={v.name} value={v.name}>
                    {v.name}
                  </option>
                ))}
              </select>
            </label>
            {chosen === null && look?.story && (
              <span className="text-[13px] text-muted">
                For those clothes, open {a.name} in the Library and press Add a view.
              </span>
            )}
            {who && (
              <span className="text-[13px] text-muted">
                Has to match what {who.name} wears in this scene.
              </span>
            )}
          </div>
        );
      })}
      <ErrorText error={pick.error} />
    </div>
  );
}
