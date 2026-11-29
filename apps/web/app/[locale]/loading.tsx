import { ConsolePageSkeleton } from '@/components/console/page-skeleton';

/**
 * Skeleton shown while a child route streams in. Page-shell only — the
 * previous version reproduced an old `.ts-cs-shell` + `aside.ts-cs-sidebar`
 * layout, which painted a phantom second sidebar INSIDE the real `<main>`
 * (the actual rail is mounted by AppChrome around it) on every navigation.
 * Text-free because this segment has no locale to hand: loading.tsx receives
 * no params, and a cookie read would make the public routes dynamic.
 */
export default function Loading() {
  return <ConsolePageSkeleton />;
}
