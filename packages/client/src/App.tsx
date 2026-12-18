import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { ThreadList } from './components/ThreadList';
import { ThreadView } from './components/ThreadView';
import { SettingsModal } from './components/SettingsModal';
import { ComposeModal } from './components/ComposeModal';
import { KeyboardShortcutsModal } from './components/KeyboardShortcutsModal';
import {
  fetchConversations,
  fetchMessages,
  sendMessage,
  archiveConversation,
  markAsRead,
  fetchAccounts,
  fetchTelemetry,
  createConversation,
} from './api';
import { Conversation, Message, AccountSyncStatus, TelemetryStats, MailFolder } from './types';

const FOLDER_LABELS: Record<MailFolder, string> = {
  all: 'Входящие (Все)',
  unread: 'Непрочитанные',
  archived: 'Архив',
  human: 'Личные',
  service: 'Сервисы',
};

const isEditableElement = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
};

export const App: React.FC = () => {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [accounts, setAccounts] = useState<AccountSyncStatus[]>([]);
  const [telemetry, setTelemetry] = useState<TelemetryStats | null>(null);

  // Folder & Search state (lifted to enable global keyboard shortcuts)
  const [activeFolder, setActiveFolder] = useState<MailFolder>('all');
  const [searchQuery, setSearchQuery] = useState('');

  // Modals state
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isComposeOpen, setIsComposeOpen] = useState(false);
  const [isShortcutsOpen, setIsShortcutsOpen] = useState(false);

  // Ephemeral shortcut feedback toast
  const [shortcutToast, setShortcutToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  // Refs for focus targets & stale async response guards
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const replyInputRef = useRef<HTMLTextAreaElement | null>(null);
  const messagesRequestIdRef = useRef(0);
  const folderRequestIdRef = useRef(0);
  const chordPrefixRef = useRef<{ key: string; expiresAt: number } | null>(null);

  const showToast = useCallback((label: string) => {
    setShortcutToast(label);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setShortcutToast(null);
    }, 1800);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  // Collapsible sidebar state (persisted)
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      try {
        return localStorage.getItem('threads_sidebar_collapsed') === 'true';
      } catch {
        return false;
      }
    }
    return false;
  });

  const toggleSidebar = useCallback(() => {
    setIsSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('threads_sidebar_collapsed', String(next));
      } catch {}
      return next;
    });
  }, []);

  // Responsive mobile detection
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    return typeof window !== 'undefined' ? window.innerWidth < 768 : false;
  });

  useEffect(() => {
    const handleResize = () => {
      setIsMobile(window.innerWidth < 768);
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const loadTelemetry = useCallback(async () => {
    if (typeof document !== 'undefined' && document.hidden) return;
    const stats = await fetchTelemetry();
    if (stats) setTelemetry(stats);
  }, []);

  const selectConversation = useCallback(async (conv: Conversation) => {
    setActiveConversationId(conv.id);
    const reqId = ++messagesRequestIdRef.current;
    const msgs = await fetchMessages(conv.id);
    // Discard stale responses if user switched threads before the previous request finished
    if (reqId === messagesRequestIdRef.current) {
      setMessages(msgs);
    }
  }, []);

  const loadConversationsForFolder = useCallback(
    async (folder: MailFolder, autoSelectDesktop = false) => {
      const reqId = ++folderRequestIdRef.current;
      const category = folder === 'human' || folder === 'service' ? folder : 'all';
      const archivedMode = folder === 'archived' ? 'only' : 'exclude';
      const convs = await fetchConversations(category, archivedMode);
      if (reqId !== folderRequestIdRef.current) return convs;

      setConversations(convs);

      if (autoSelectDesktop && convs.length > 0 && window.innerWidth >= 768) {
        selectConversation(convs[0]);
      } else if (convs.length === 0) {
        setActiveConversationId(null);
        setMessages([]);
      }
      return convs;
    },
    [selectConversation]
  );

  const loadData = useCallback(async () => {
    const [convs, accs] = await Promise.all([
      loadConversationsForFolder(activeFolder, false),
      fetchAccounts(),
    ]);
    setAccounts(accs);
    if (convs.length > 0 && !activeConversationId && window.innerWidth >= 768) {
      selectConversation(convs[0]);
    }
  }, [activeFolder, activeConversationId, loadConversationsForFolder, selectConversation]);

  // Initial load on mount
  useEffect(() => {
    let mounted = true;
    (async () => {
      const [convs, accs] = await Promise.all([
        fetchConversations('all', 'exclude'),
        fetchAccounts(),
      ]);
      if (!mounted) return;
      setConversations(convs);
      setAccounts(accs);
      if (convs.length > 0 && window.innerWidth >= 768) {
        selectConversation(convs[0]);
      }
    })();
    return () => {
      mounted = false;
    };
  }, [selectConversation]);

  // Fetch telemetry only while Settings modal is open (eliminates constant idle polling)
  useEffect(() => {
    if (!isSettingsOpen) return;
    loadTelemetry();
    const interval = window.setInterval(loadTelemetry, 10000);
    return () => window.clearInterval(interval);
  }, [isSettingsOpen, loadTelemetry]);

  const handleChangeFolder = useCallback(
    (folder: MailFolder) => {
      setActiveFolder(folder);
      loadConversationsForFolder(folder, true);
    },
    [loadConversationsForFolder]
  );

  // Derived visible conversations (memoized for performance and J/K keyboard navigation)
  const visibleConversations = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return conversations.filter((c) => {
      if (activeFolder === 'unread' && c.unreadCount === 0) return false;
      if (!q) return true;
      return (
        c.contact.displayName.toLowerCase().includes(q) ||
        c.contact.primaryEmail.toLowerCase().includes(q) ||
        c.subjectContext.toLowerCase().includes(q) ||
        c.lastMessageSnippet.toLowerCase().includes(q)
      );
    });
  }, [conversations, activeFolder, searchQuery]);

  const activeConversation = useMemo(
    () => conversations.find((c) => c.id === activeConversationId) || null,
    [conversations, activeConversationId]
  );

  // Send message explicitly targeted to a specific conversation (prevents wrong-recipient bug)
  const sendMessageToConversation = useCallback(
    async (targetConversation: Conversation, text: string) => {
      const userEmail = accounts[0]?.email || 'user@threads.local';
      const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

      const tempMsg: Message = {
        id: tempId,
        conversationId: targetConversation.id,
        providerMessageId: `<out-${Date.now()}@threads.local>`,
        provider: targetConversation.providerBadge === 'yandex' ? 'yandex' : 'gmail',
        sender: { name: 'Вы', email: userEmail },
        recipients: [targetConversation.contact.primaryEmail],
        subject: targetConversation.subjectContext,
        timestamp: Date.now(),
        isOutgoing: true,
        status: 'pending',
        cleanBody: text,
        attachments: [],
      };

      setMessages((prev) => [...prev, tempMsg]);

      const sent = await sendMessage(targetConversation.id, text);
      if (sent) {
        setMessages((prev) => prev.map((m) => (m.id === tempId ? sent : m)));
        const category = activeFolder === 'human' || activeFolder === 'service' ? activeFolder : 'all';
        const archivedMode = activeFolder === 'archived' ? 'only' : 'exclude';
        const updatedConvs = await fetchConversations(category, archivedMode);
        setConversations(updatedConvs);
      } else {
        setMessages((prev) =>
          prev.map((m) => (m.id === tempId ? { ...m, status: 'failed' } : m))
        );
      }
    },
    [accounts, activeFolder]
  );

  const handleSendMessage = useCallback(
    async (text: string) => {
      if (!activeConversation) return;
      await sendMessageToConversation(activeConversation, text);
    },
    [activeConversation, sendMessageToConversation]
  );

  const handleArchiveConversation = useCallback(
    async (convId: string) => {
      const res = await archiveConversation(convId);
      if (!res.ok) return;

      const updated = conversations.filter((c) => c.id !== convId);
      setConversations(updated);

      if (activeConversationId === convId) {
        if (updated.length > 0 && !isMobile) {
          selectConversation(updated[0]);
        } else {
          setActiveConversationId(null);
          setMessages([]);
        }
      }
      showToast(res.isArchived ? 'Перемещено в архив' : 'Возвращено во входящие');
    },
    [conversations, activeConversationId, isMobile, selectConversation, showToast]
  );

  const handleMarkAsRead = useCallback(
    async (convId: string) => {
      const ok = await markAsRead(convId);
      if (!ok) return;
      setConversations((prev) =>
        prev.map((c) => (c.id === convId ? { ...c, unreadCount: 0 } : c))
      );
      showToast('Отмечено прочитанным');
    },
    [showToast]
  );

  const handleSendNewMessage = useCallback(
    async (recipient: string, subject: string, body: string) => {
      const normalizedRecipient = recipient.trim().toLowerCase();
      const existing = conversations.find(
        (c) => c.contact.primaryEmail.toLowerCase() === normalizedRecipient && !c.isArchived
      );
      if (existing) {
        await selectConversation(existing);
        await sendMessageToConversation(existing, body);
      } else {
        const created = await createConversation(recipient, subject, body);
        if (created) {
          if (activeFolder === 'archived') {
            setActiveFolder('all');
            const fresh = await fetchConversations('all', 'exclude');
            setConversations(fresh);
          } else {
            setConversations((prev) => [created.conversation, ...prev]);
          }
          setActiveConversationId(created.conversation.id);
          setMessages([created.message]);
        }
      }
    },
    [conversations, activeFolder, selectConversation, sendMessageToConversation]
  );

  // Focus search helper (auto-expands sidebar on desktop if collapsed)
  const focusSearch = useCallback(() => {
    if (isSidebarCollapsed && !isMobile) {
      setIsSidebarCollapsed(false);
      try {
        localStorage.setItem('threads_sidebar_collapsed', 'false');
      } catch {}
    }
    if (isMobile && activeConversationId) {
      setActiveConversationId(null);
    }
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  }, [isSidebarCollapsed, isMobile, activeConversationId]);

  // Global Keyboard Shortcuts Engine
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const lowerKey = e.key.toLowerCase();
      const hasModifier = e.metaKey || e.ctrlKey;

      // Modifier shortcuts work globally
      if (hasModifier && !e.altKey) {
        if (lowerKey === 'b') {
          e.preventDefault();
          toggleSidebar();
          return;
        }
        if (lowerKey === 'k') {
          e.preventDefault();
          setIsShortcutsOpen(false);
          setIsComposeOpen(false);
          setIsSettingsOpen(false);
          focusSearch();
          return;
        }
        if (e.key === '/') {
          e.preventDefault();
          setIsShortcutsOpen((prev) => !prev);
          return;
        }
      }

      // Escape always closes active modal or clears/blurs search
      if (e.key === 'Escape') {
        if (isShortcutsOpen) {
          e.preventDefault();
          setIsShortcutsOpen(false);
          return;
        }
        if (isComposeOpen) {
          e.preventDefault();
          setIsComposeOpen(false);
          return;
        }
        if (isSettingsOpen) {
          e.preventDefault();
          setIsSettingsOpen(false);
          return;
        }
        if (document.activeElement === searchInputRef.current) {
          if (searchQuery) {
            setSearchQuery('');
          } else {
            searchInputRef.current?.blur();
          }
          return;
        }
        if (document.activeElement instanceof HTMLElement && isEditableElement(document.activeElement)) {
          document.activeElement.blur();
          return;
        }
      }

      // Ignore non-modifier shortcuts while typing in inputs or when a modal is open
      if (isEditableElement(e.target) || isComposeOpen || isSettingsOpen) {
        return;
      }

      // Toggle shortcuts help modal with ?
      if (e.key === '?' || (e.shiftKey && e.key === '/')) {
        e.preventDefault();
        setIsShortcutsOpen((prev) => !prev);
        return;
      }

      if (isShortcutsOpen || hasModifier || e.altKey) {
        return;
      }

      // Handle second key of a "G -> X" folder chord
      const now = Date.now();
      if (chordPrefixRef.current && chordPrefixRef.current.key === 'g' && now <= chordPrefixRef.current.expiresAt) {
        chordPrefixRef.current = null;
        const chordMap: Record<string, MailFolder> = {
          i: 'all',
          u: 'unread',
          a: 'archived',
          h: 'human',
          s: 'service',
        };
        const targetFolder = chordMap[lowerKey];
        if (targetFolder) {
          e.preventDefault();
          handleChangeFolder(targetFolder);
          showToast(`Папка: ${FOLDER_LABELS[targetFolder]}`);
          return;
        }
      } else {
        chordPrefixRef.current = null;
      }

      // Start "G" chord for switching folders
      if (lowerKey === 'g') {
        chordPrefixRef.current = { key: 'g', expiresAt: now + 900 };
        return;
      }

      // Quick numeric folder switching (1-5)
      const numericFolderMap: Record<string, MailFolder> = {
        '1': 'all',
        '2': 'unread',
        '3': 'archived',
        '4': 'human',
        '5': 'service',
      };
      if (numericFolderMap[e.key]) {
        e.preventDefault();
        const folder = numericFolderMap[e.key];
        handleChangeFolder(folder);
        showToast(`Папка: ${FOLDER_LABELS[folder]}`);
        return;
      }

      // Search focus
      if (e.key === '/') {
        e.preventDefault();
        focusSearch();
        return;
      }

      // Compose new email
      if (lowerKey === 'c') {
        e.preventDefault();
        setIsComposeOpen(true);
        return;
      }

      // Open settings
      if (e.key === ',') {
        e.preventDefault();
        setIsSettingsOpen(true);
        return;
      }

      // Archive / unarchive active thread
      if (lowerKey === 'e' && activeConversation) {
        e.preventDefault();
        handleArchiveConversation(activeConversation.id);
        return;
      }

      // Focus reply composer
      if (lowerKey === 'r' && activeConversation) {
        e.preventDefault();
        replyInputRef.current?.focus();
        return;
      }

      // Mark active thread as read
      if (lowerKey === 'u' && activeConversation) {
        e.preventDefault();
        handleMarkAsRead(activeConversation.id);
        return;
      }

      // Navigate thread list (J / ArrowDown = next, K / ArrowUp = previous)
      if ((lowerKey === 'j' || e.key === 'ArrowDown') && visibleConversations.length > 0) {
        e.preventDefault();
        const currentIndex = visibleConversations.findIndex((c) => c.id === activeConversationId);
        const nextIndex = currentIndex < visibleConversations.length - 1 ? currentIndex + 1 : 0;
        selectConversation(visibleConversations[nextIndex]);
        return;
      }

      if ((lowerKey === 'k' || e.key === 'ArrowUp') && visibleConversations.length > 0) {
        e.preventDefault();
        const currentIndex = visibleConversations.findIndex((c) => c.id === activeConversationId);
        const prevIndex = currentIndex > 0 ? currentIndex - 1 : visibleConversations.length - 1;
        selectConversation(visibleConversations[prevIndex]);
        return;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    toggleSidebar,
    focusSearch,
    isShortcutsOpen,
    isComposeOpen,
    isSettingsOpen,
    searchQuery,
    activeConversation,
    activeConversationId,
    visibleConversations,
    handleChangeFolder,
    handleArchiveConversation,
    handleMarkAsRead,
    selectConversation,
    showToast,
  ]);

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[#0A0A0C] text-[#EDEDED] font-sans antialiased selection:bg-white selection:text-black relative">
      {/* Mobile Single Screen flow */}
      {isMobile ? (
        activeConversation ? (
          <div className="flex-1 flex flex-col h-full overflow-hidden">
            <ThreadView
              conversation={activeConversation}
              messages={messages}
              onSendMessage={handleSendMessage}
              onArchiveConversation={handleArchiveConversation}
              onMarkAsRead={handleMarkAsRead}
              onOpenShortcuts={() => setIsShortcutsOpen(true)}
              replyInputRef={replyInputRef}
              onBack={() => setActiveConversationId(null)}
              isMobile={true}
            />
          </div>
        ) : (
          <div className="flex-1 flex flex-col h-full overflow-hidden w-full">
            <ThreadList
              conversations={visibleConversations}
              activeConversationId={activeConversationId}
              activeFolder={activeFolder}
              searchQuery={searchQuery}
              onChangeFolder={handleChangeFolder}
              onSearchChange={setSearchQuery}
              onSelectConversation={selectConversation}
              onOpenCompose={() => setIsComposeOpen(true)}
              onOpenSettings={() => setIsSettingsOpen(true)}
              onOpenShortcuts={() => setIsShortcutsOpen(true)}
              searchInputRef={searchInputRef}
              isMobile={true}
            />
          </div>
        )
      ) : (
        /* Desktop Clean 2-Column Flow */
        <>
          {/* Screen 1: Thread List (Collapsible: 68px vs 340px) */}
          <div
            className={`${
              isSidebarCollapsed ? 'w-[68px]' : 'w-[340px]'
            } flex-shrink-0 flex flex-col h-full transition-[width] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] will-change-[width] overflow-hidden`}
          >
            <ThreadList
              conversations={visibleConversations}
              activeConversationId={activeConversationId}
              activeFolder={activeFolder}
              searchQuery={searchQuery}
              onChangeFolder={handleChangeFolder}
              onSearchChange={setSearchQuery}
              onSelectConversation={selectConversation}
              onOpenCompose={() => setIsComposeOpen(true)}
              onOpenSettings={() => setIsSettingsOpen(true)}
              onOpenShortcuts={() => setIsShortcutsOpen(true)}
              searchInputRef={searchInputRef}
              isCollapsed={isSidebarCollapsed}
              onToggleCollapse={toggleSidebar}
              isMobile={false}
            />
          </div>

          {/* Screen 2: Thread View (flex-1) */}
          <div className="flex-1 flex flex-col h-full min-w-0">
            <ThreadView
              conversation={activeConversation}
              messages={messages}
              onSendMessage={handleSendMessage}
              onArchiveConversation={handleArchiveConversation}
              onMarkAsRead={handleMarkAsRead}
              onOpenShortcuts={() => setIsShortcutsOpen(true)}
              replyInputRef={replyInputRef}
              isMobile={false}
            />
          </div>
        </>
      )}

      {/* Subtle Keyboard Action Feedback Toast */}
      {shortcutToast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-5 right-5 z-40 px-3.5 py-2 rounded-xl bg-[#18181D] border border-white/10 shadow-2xl text-xs font-medium text-[#EDEDED] flex items-center gap-2 pointer-events-none"
        >
          <i className="ph-bold ph-command text-sm text-[#A1A1AA]"></i>
          <span>{shortcutToast}</span>
        </div>
      )}

      {/* Modals */}
      <SettingsModal
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        accounts={accounts}
        telemetry={telemetry}
        onAccountsUpdated={loadData}
      />

      <ComposeModal
        isOpen={isComposeOpen}
        onClose={() => setIsComposeOpen(false)}
        onSendNewMessage={handleSendNewMessage}
      />

      <KeyboardShortcutsModal
        isOpen={isShortcutsOpen}
        onClose={() => setIsShortcutsOpen(false)}
      />
    </div>
  );
};
