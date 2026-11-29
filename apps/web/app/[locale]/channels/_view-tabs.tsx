import Link from 'next/link';

interface Props {
  active: 'directory' | 'chat';
  ariaLabel: string;
  directoryLabel: string;
  chatLabel: string;
}

export function ChannelViewTabs({ active, ariaLabel, directoryLabel, chatLabel }: Props) {
  return (
    <nav className="ts-channel-view-tabs" aria-label={ariaLabel}>
      <div className="ts-segmented">
        <Link
          href="/channels"
          prefetch={false}
          className={`ts-segmented__opt${active === 'directory' ? ' is-on' : ''}`}
          aria-current={active === 'directory' ? 'page' : undefined}
        >
          {directoryLabel}
        </Link>
        <Link
          href="/channels/chat"
          prefetch={false}
          className={`ts-segmented__opt${active === 'chat' ? ' is-on' : ''}`}
          aria-current={active === 'chat' ? 'page' : undefined}
        >
          {chatLabel}
        </Link>
      </div>
    </nav>
  );
}
