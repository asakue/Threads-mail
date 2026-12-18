import React, { useState, useMemo, useEffect, useRef } from 'react';

interface ShortcutItem {
  id: string;
  label: string;
  description: string;
  keys: string[];
  isChord?: boolean;
  altKeys?: string[];
  keywords: string;
}

interface ShortcutGroup {
  title: string;
  items: ShortcutItem[];
}

const isMacPlatform = (): boolean => {
  if (typeof navigator === 'undefined') return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
};

interface KeyboardShortcutsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const KeyboardShortcutsModal: React.FC<KeyboardShortcutsModalProps> = React.memo(({
  isOpen,
  onClose,
}) => {
  const [query, setQuery] = useState('');
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const modKey = useMemo(() => (isMacPlatform() ? '⌘' : 'Ctrl'), []);

  const groups: ShortcutGroup[] = useMemo(
    () => [
      {
        title: 'Действия с письмами',
        items: [
          {
            id: 'archive',
            label: 'В архив / вернуть из архива',
            description: 'Перемещает открытый диалог в архив или обратно',
            keys: ['E'],
            keywords: 'archive архив убрать',
          },
          {
            id: 'reply',
            label: 'Ответить в диалоге',
            description: 'Переводит фокус в поле быстрого ответа',
            keys: ['R'],
            keywords: 'reply ответ написать message',
          },
          {
            id: 'compose',
            label: 'Новое письмо',
            description: 'Открывает окно создания нового диалога',
            keys: ['C'],
            keywords: 'compose new новое письмо создать',
          },
          {
            id: 'read',
            label: 'Отметить прочитанным',
            description: 'Снимает отметку непрочитанного с текущего диалога',
            keys: ['U'],
            keywords: 'read unread прочитано отметить',
          },
        ],
      },
      {
        title: 'Переключение папок',
        items: [
          {
            id: 'folder-all',
            label: 'Входящие (Все)',
            description: 'Показать все активные диалоги',
            keys: ['G', 'I'],
            isChord: true,
            altKeys: ['1'],
            keywords: 'inbox folder папка входящие все all',
          },
          {
            id: 'folder-unread',
            label: 'Непрочитанные',
            description: 'Отфильтровать только непрочитанные переписки',
            keys: ['G', 'U'],
            isChord: true,
            altKeys: ['2'],
            keywords: 'unread folder папка непрочитанные',
          },
          {
            id: 'folder-archive',
            label: 'Архив',
            description: 'Перейти в папку архивных диалогов',
            keys: ['G', 'A'],
            isChord: true,
            altKeys: ['3'],
            keywords: 'archive folder папка архив',
          },
          {
            id: 'folder-human',
            label: 'Личные',
            description: 'Только живые переписки с людьми',
            keys: ['G', 'H'],
            isChord: true,
            altKeys: ['4'],
            keywords: 'human personal folder папка личные люди',
          },
          {
            id: 'folder-service',
            label: 'Сервисы',
            description: 'Уведомления от сервисов и рассылок',
            keys: ['G', 'S'],
            isChord: true,
            altKeys: ['5'],
            keywords: 'service notifications folder папка сервисы',
          },
        ],
      },
      {
        title: 'Поиск и навигация',
        items: [
          {
            id: 'search',
            label: 'Поиск по диалогам',
            description: 'Активирует строку поиска по контактам и темам',
            keys: ['/'],
            altKeys: [modKey, 'K'],
            keywords: 'search find поиск найти',
          },
          {
            id: 'next',
            label: 'Следующий диалог',
            description: 'Перейти к следующему треду в списке',
            keys: ['J'],
            altKeys: ['↓'],
            keywords: 'next down вниз следующий навигация',
          },
          {
            id: 'prev',
            label: 'Предыдущий диалог',
            description: 'Перейти к предыдущему треду в списке',
            keys: ['K'],
            altKeys: ['↑'],
            keywords: 'previous up вверх предыдущий навигация',
          },
          {
            id: 'escape',
            label: 'Закрыть / сбросить фокус',
            description: 'Закрывает модальное окно или очищает поиск',
            keys: ['Esc'],
            keywords: 'escape close cancel закрыть отмена',
          },
        ],
      },
      {
        title: 'Интерфейс',
        items: [
          {
            id: 'sidebar',
            label: 'Свернуть / развернуть панель',
            description: 'Переключает компактный режим списка диалогов',
            keys: [modKey, 'B'],
            keywords: 'sidebar panel панель меню свернуть',
          },
          {
            id: 'settings',
            label: 'Настройки почты',
            description: 'Открывает управление ящиками и режимом чтения',
            keys: [','],
            keywords: 'settings preferences настройки аккаунты',
          },
          {
            id: 'shortcuts',
            label: 'Справка горячих клавиш',
            description: 'Открывает или закрывает это окно',
            keys: ['?'],
            altKeys: [modKey, '/'],
            keywords: 'shortcuts help hotkeys клавиши справка',
          },
        ],
      },
    ],
    [modKey]
  );

  useEffect(() => {
    if (!isOpen) {
      setQuery('');
      return;
    }
    const frame = requestAnimationFrame(() => {
      filterInputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [isOpen]);

  const filteredGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return groups;
    return groups
      .map((group) => ({
        ...group,
        items: group.items.filter(
          (item) =>
            item.label.toLowerCase().includes(q) ||
            item.description.toLowerCase().includes(q) ||
            item.keywords.toLowerCase().includes(q) ||
            item.keys.join(' ').toLowerCase().includes(q)
        ),
      }))
      .filter((group) => group.items.length > 0);
  }, [groups, query]);

  if (!isOpen) return null;

  const renderKeySequence = (keys: string[], isChord?: boolean) => (
    <span className="inline-flex items-center gap-1">
      {keys.map((key, index) => (
        <React.Fragment key={`${key}-${index}`}>
          {index > 0 && (
            <span className="text-[10px] text-[#52525B] font-mono">
              {isChord ? '→' : '+'}
            </span>
          )}
          <kbd className="min-w-[22px] h-[22px] px-1.5 inline-flex items-center justify-center rounded-md bg-[#1A1A20] border border-white/10 text-[11px] font-mono font-medium text-[#EDEDED] shadow-[inset_0_-1px_0_rgba(255,255,255,0.06)]">
            {key}
          </kbd>
        </React.Fragment>
      ))}
    </span>
  );

  return (
    <div
      className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 select-none"
      role="dialog"
      aria-modal="true"
      aria-labelledby="shortcuts-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-[#121216] border border-white/[0.08] rounded-2xl w-full max-w-2xl shadow-2xl overflow-hidden flex flex-col max-h-[85vh]">
        {/* Header */}
        <div className="px-5 md:px-6 pt-5 pb-4 border-b border-white/[0.06] space-y-3.5 flex-shrink-0">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-white/[0.05] border border-white/[0.08] flex items-center justify-center text-[#EDEDED]">
                <i className="ph-bold ph-keyboard text-base"></i>
              </div>
              <div>
                <h2 id="shortcuts-modal-title" className="text-base font-semibold text-white tracking-tight">
                  Горячие клавиши
                </h2>
                <p className="text-xs text-[#71717A]">
                  Быстрое управление почтой без мыши
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="text-[#71717A] hover:text-white p-1.5 rounded-lg hover:bg-white/5 transition"
              title="Закрыть (Esc)"
              aria-label="Закрыть"
            >
              <i className="ph-bold ph-x text-base"></i>
            </button>
          </div>

          {/* Quick filter */}
          <div className="relative">
            <i className="ph-bold ph-magnifying-glass absolute left-3 top-1/2 -translate-y-1/2 text-xs text-[#71717A]"></i>
            <input
              ref={filterInputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Фильтр команд (например: архив, ответ, папка, поиск)..."
              className="w-full bg-[#16161B] border border-white/[0.06] focus:border-white/20 rounded-xl pl-8 pr-8 py-2 text-xs text-white placeholder-[#71717A] outline-none transition"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-xs text-[#71717A] hover:text-white"
              >
                <i className="ph-bold ph-x"></i>
              </button>
            )}
          </div>
        </div>

        {/* Shortcut Grid */}
        <div className="flex-1 overflow-y-auto px-5 md:px-6 py-4">
          {filteredGroups.length === 0 ? (
            <div className="py-12 text-center text-xs text-[#71717A]">
              Команды по запросу «{query}» не найдены
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              {filteredGroups.map((group) => (
                <section key={group.title} className="space-y-2">
                  <h3 className="text-[11px] font-mono uppercase tracking-wider text-[#71717A]">
                    {group.title}
                  </h3>
                  <div className="rounded-xl bg-[#16161B] border border-white/[0.05] divide-y divide-white/[0.04]">
                    {group.items.map((item) => (
                      <div
                        key={item.id}
                        className="px-3 py-2.5 flex items-center justify-between gap-3"
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-[#EDEDED] truncate">
                            {item.label}
                          </div>
                          <div className="text-[11px] text-[#71717A] truncate mt-0.5">
                            {item.description}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 flex-shrink-0">
                          {renderKeySequence(item.keys, item.isChord)}
                          {item.altKeys && (
                            <>
                              <span className="text-[10px] text-[#52525B]">/</span>
                              {renderKeySequence(item.altKeys, false)}
                            </>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 md:px-6 py-3 border-t border-white/[0.06] bg-[#0F0F12] flex items-center justify-between text-[11px] text-[#71717A] flex-shrink-0">
          <span className="flex items-center gap-1.5">
            <span>Подсказка: нажмите</span>
            {renderKeySequence(['?'])}
            <span>в любой момент для вызова справки</span>
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-lg bg-white text-black font-medium text-xs hover:bg-[#E5E5E7] transition"
          >
            Закрыть
          </button>
        </div>
      </div>
    </div>
  );
});
