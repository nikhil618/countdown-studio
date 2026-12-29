import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import type { AssetDetail, BuildKind } from '@studio/shared';
import { api } from '../api';
import { Modal } from './ProjectDialogs';
import { ErrorText, btnLink, btnPrimary, field, label } from './ui';

const EXAMPLE: Record<BuildKind, { name: string; ask: string }> = {
  character: { name: 'Dry clothes', ask: 'The same clothes, but dry and clean, with dry hair' },
  scene: { name: 'At night', ask: 'The same place at night, with only the street lamps lit' },
  prop: { name: 'Torn open', ask: 'The same bag with its side torn open' },
};

/** Names a new picture of a finished asset and opens the builder that makes it. */
export function AddViewDialog({
  a,
  kind,
  projectId,
  onClose,
}: {
  a: AssetDetail;
  kind: BuildKind;
  projectId?: string;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [ask, setAsk] = useState('');
  const start = useMutation({
    mutationFn: () =>
      api.createBuild({
        kind,
        project_id: projectId,
        edit_asset_id: a.id,
        view_name: name.trim(),
      }),
    onSuccess: (b) =>
      void navigate({ to: '/library/build', search: { build: b.id, about: ask.trim() } }),
  });
  const ready = !!name.trim() && !!ask.trim() && !start.isPending;
  return (
    <Modal title={`Add a view to ${a.name}`} onClose={onClose}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) start.mutate();
        }}
      >
        <p className="m-0 text-[15px]">
          It is made from {a.name}’s current picture. The pictures {a.name} has now stay, and shots
          keep using them until you pick the new one.
        </p>
        <label className={label}>
          Name
          <input
            className={field}
            value={name}
            maxLength={60}
            placeholder={EXAMPLE[kind].name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className={label}>
          What is different
          <textarea
            className={`${field} min-h-24`}
            value={ask}
            maxLength={1500}
            placeholder={EXAMPLE[kind].ask}
            onChange={(e) => setAsk(e.target.value)}
          />
        </label>
        <span className="text-[13px] text-muted">
          Already have the picture? Close this and use Edit, Add a picture.
        </span>
        <ErrorText error={start.error} />
        <div className="flex flex-wrap justify-end gap-3">
          <button type="button" className={btnLink} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className={btnPrimary} disabled={!ready}>
            {start.isPending ? 'Opening…' : 'Open it in the builder'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
