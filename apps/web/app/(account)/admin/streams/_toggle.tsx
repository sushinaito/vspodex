'use client';

import { useState, useTransition } from 'react';
import { setStreamHiddenAction } from '@/lib/actions/streams';

export function StreamHideToggle({ streamId, initialHidden }: { streamId: string; initialHidden: boolean }) {
  const [hidden, setHidden] = useState(initialHidden);
  const [pending, start] = useTransition();
  return (
    <label className="inline-flex cursor-pointer items-center gap-2 text-xs">
      <input
        type="checkbox"
        checked={hidden}
        disabled={pending}
        onChange={(e) =>
          start(async () => {
            await setStreamHiddenAction(streamId, e.target.checked);
            setHidden(e.target.checked);
          })
        }
      />
      <span>{hidden ? 'Hidden' : 'Visible'}</span>
    </label>
  );
}
