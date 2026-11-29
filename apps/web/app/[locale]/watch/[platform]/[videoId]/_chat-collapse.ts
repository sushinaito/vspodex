'use client';

import { useCallback, useSyncExternalStore } from 'react';
import { readUiPrefs } from '@/lib/preferences/ui-prefs';

const CHAT_COLLAPSED_KEY = 'watch:chatCollapsed';
const CHAT_COLLAPSED_EVENT = 'watch:chat-collapsed';
let currentCollapsed: boolean | undefined;
let hasUnpersistedChange = false;
let subscriberCount = 0;

function refreshFromStorage() {
  // A settings-page default (`on`/`off`) wins over the remembered state. This
  // runs whenever the first chat control mounts, i.e. on each watch page visit.
  const preferred = readUiPrefs().watchChatCollapsed;
  if (preferred !== 'last') {
    currentCollapsed = preferred === 'on';
    return;
  }
  try {
    currentCollapsed = window.localStorage.getItem(CHAT_COLLAPSED_KEY) === '1';
  } catch {
    // Preserve the same-tab choice if storage becomes unavailable.
    currentCollapsed ??= false;
  }
}

function getSnapshot(): boolean {
  if (currentCollapsed === undefined) refreshFromStorage();
  return currentCollapsed ?? false;
}

function subscribe(onChange: () => void): () => void {
  // Catch changes made while no watch controls were mounted, without replacing
  // a local interaction whose persistence failed with an older stored value.
  if (subscriberCount === 0 && !hasUnpersistedChange) refreshFromStorage();
  subscriberCount += 1;
  const onStorage = (e: StorageEvent) => {
    if (e.key !== CHAT_COLLAPSED_KEY && e.key !== null) return;
    currentCollapsed = e.newValue === '1';
    hasUnpersistedChange = false;
    onChange();
  };
  window.addEventListener(CHAT_COLLAPSED_EVENT, onChange);
  window.addEventListener('storage', onStorage);
  return () => {
    subscriberCount -= 1;
    window.removeEventListener(CHAT_COLLAPSED_EVENT, onChange);
    window.removeEventListener('storage', onStorage);
  };
}

/**
 * Shared same-tab state for chat collapse/restore controls. Persistence is
 * best effort; a failed storage operation must not disable a local UI action.
 * Storage events synchronize other tabs, including clear(). The server
 * snapshot stays visible so hydration never mismatches.
 */
export function useChatCollapsed(): [boolean, (next: boolean) => void] {
  const collapsed = useSyncExternalStore(subscribe, getSnapshot, () => false);

  const set = useCallback((next: boolean) => {
    currentCollapsed = next;
    hasUnpersistedChange = true;
    try {
      if (next) window.localStorage.setItem(CHAT_COLLAPSED_KEY, '1');
      else window.localStorage.removeItem(CHAT_COLLAPSED_KEY);
      hasUnpersistedChange = false;
    } catch {
      // The in-memory snapshot remains authoritative for this tab.
    }
    window.dispatchEvent(new Event(CHAT_COLLAPSED_EVENT));
  }, []);

  return [collapsed, set];
}
