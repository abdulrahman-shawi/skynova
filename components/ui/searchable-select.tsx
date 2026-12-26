"use client";

import React from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import { Search, ChevronDown, X } from "lucide-react";

export interface SearchableOption {
  value: string | number;
  label: string;
}

interface SearchableSelectProps {
  label: string;
  options: SearchableOption[];
  value?: string | number | null;
  onChange: (value: string | number) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  error?: string;
  disabled?: boolean;
  // عدد العناصر الظاهرة عند فتح القائمة قبل الكتابة في البحث
  defaultLimit?: number;
}

// هوامش القائمة المنسدلة عن حافة الشاشة
const DROPDOWN_MARGIN = 8;

// أصغر ارتفاع مسموح للقائمة قبل فتحها للأعلى بدل الأسفل
const MIN_LIST_HEIGHT = 120;

export function SearchableSelect({
  label,
  options,
  value,
  onChange,
  placeholder = "اختر عنصراً...",
  searchPlaceholder = "ابحث هنا...",
  error,
  disabled = false,
  defaultLimit,
}: SearchableSelectProps) {
  const [isOpen, setIsOpen] = React.useState(false);
  const [search, setSearch] = React.useState("");
  const [mounted, setMounted] = React.useState(false);
  const [position, setPosition] = React.useState<{
    top?: number;
    bottom?: number;
    left: number;
    width: number;
    maxHeight: number;
  } | null>(null);
  const containerRef = React.useRef<HTMLDivElement>(null);
  const buttonRef = React.useRef<HTMLButtonElement>(null);
  const listRef = React.useRef<HTMLDivElement>(null);

  const selectedLabel = React.useMemo(() => {
    const found = options.find((opt) => String(opt.value) === String(value));
    return found ? found.label : "";
  }, [options, value]);

  const filteredOptions = React.useMemo(() => {
    const term = search.trim().toLowerCase();
    if (!term) return defaultLimit ? options.slice(0, defaultLimit) : options;
    return options.filter((opt) => opt.label.toLowerCase().includes(term));
  }, [options, search, defaultLimit]);

  // تحديد موضع القائمة عند فتحها (تُعرض عبر Portal خارج النافذة حتى لا تقصّها overflow)
  const updatePosition = React.useCallback(() => {
    const rect = buttonRef.current?.getBoundingClientRect();
    if (!rect) return;
    const spaceBelow = window.innerHeight - rect.bottom - DROPDOWN_MARGIN;
    const spaceAbove = rect.top - DROPDOWN_MARGIN;
    const openUp = spaceBelow < MIN_LIST_HEIGHT && spaceAbove > spaceBelow;
    const maxHeight = Math.max(MIN_LIST_HEIGHT, openUp ? spaceAbove : spaceBelow);
    if (openUp) {
      setPosition({
        bottom: window.innerHeight - rect.top + 4,
        left: rect.left,
        width: rect.width,
        maxHeight,
      });
    } else {
      setPosition({
        top: rect.bottom + 4,
        left: rect.left,
        width: rect.width,
        maxHeight,
      });
    }
  }, []);

  React.useEffect(() => setMounted(true), []);

  React.useEffect(() => {
    if (!isOpen) return;
    updatePosition();
    // باستخدام capture لالتقاط تمرير حاوية النافذة أيضاً (scroll لا يتب burbuje)
    const handleScroll = () => updatePosition();
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleScroll);
    return () => {
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleScroll);
    };
  }, [isOpen, updatePosition]);

  React.useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      const target = event.target as Node;
      const insideTrigger = containerRef.current?.contains(target);
      const insideList = listRef.current?.contains(target);
      if (!insideTrigger && !insideList) {
        setIsOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  React.useEffect(() => {
    if (!isOpen) {
      setSearch("");
    }
  }, [isOpen]);

  React.useEffect(() => {
    if (!isOpen) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setIsOpen(false);
    };
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [isOpen]);

  const handleSelect = (optionValue: string | number) => {
    onChange(optionValue);
    setIsOpen(false);
    setSearch("");
  };

  const handleClear = (e: React.MouseEvent) => {
    e.stopPropagation();
    onChange("");
  };

  const dropdown =
    isOpen && mounted && position ? (
      <div
        ref={listRef}
        style={{
          position: "fixed",
          top: position.top,
          bottom: position.bottom,
          left: position.left,
          width: position.width,
          maxHeight: position.maxHeight,
        }}
        className={cn(
          // pointer-events-auto لأن نوافذ Radix تعطل الأحداث خارج Dialog.Content
          "z-[100] flex flex-col overflow-hidden rounded-md border bg-white shadow-lg pointer-events-auto",
          "dark:border-slate-800 dark:bg-slate-950"
        )}
        data-searchable-dropdown
      >
        <div className="flex items-center gap-2 border-b px-3 py-2 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/50">
          <Search size={16} className="text-slate-400" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={searchPlaceholder}
            className="flex-1 bg-transparent text-right text-sm text-slate-700 outline-none placeholder:text-slate-400 dark:text-slate-200"
            autoFocus
          />
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {filteredOptions.length > 0 ? (
            filteredOptions.map((option) => (
              <button
                key={String(option.value)}
                type="button"
                onClick={() => handleSelect(option.value)}
                className={cn(
                  "w-full px-3 py-2 text-right text-sm transition-colors",
                  "text-slate-700 dark:text-slate-200",
                  "hover:bg-blue-50 dark:hover:bg-blue-900/20",
                  String(value) === String(option.value) &&
                    "bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300"
                )}
              >
                {option.label}
              </button>
            ))
          ) : (
            <div className="px-3 py-4 text-center text-sm text-slate-400">
              لا توجد نتائج
            </div>
          )}
        </div>
      </div>
    ) : null;

  return (
    <div className="flex flex-col gap-1.5 w-full text-right" ref={containerRef}>
      <label className="text-sm font-semibold text-slate-700 dark:text-slate-300">
        {label}
      </label>

      <div className="relative">
        <button
          ref={buttonRef}
          type="button"
          onClick={() => !disabled && setIsOpen(!isOpen)}
          disabled={disabled}
          className={cn(
            "flex h-10 w-full items-center justify-between rounded-md border bg-white px-3 py-2 text-sm transition-all outline-none text-right",
            "focus-within:ring-2 focus-within:ring-blue-500/20 focus-within:border-blue-500",
            "disabled:cursor-not-allowed disabled:opacity-50",
            "dark:border-slate-800 dark:bg-slate-950 dark:text-slate-200",
            error && "border-red-500 focus-within:ring-red-500/20 focus-within:border-red-500",
            isOpen && "ring-2 ring-blue-500/20 border-blue-500"
          )}
        >
          <span className={cn("truncate", !selectedLabel && "text-slate-400")}>
            {selectedLabel || placeholder}
          </span>
          <div className="flex items-center gap-1">
            {value && (
              <span
                onClick={handleClear}
                className="p-0.5 hover:bg-slate-100 dark:hover:bg-slate-800 rounded transition-colors"
              >
                <X size={14} className="text-slate-400" />
              </span>
            )}
            <ChevronDown
              size={16}
              className={cn("text-slate-400 transition-transform", isOpen && "rotate-180")}
            />
          </div>
        </button>

        {dropdown && createPortal(dropdown, document.body)}
      </div>

      {error && <span className="text-xs text-red-500 font-medium">{error}</span>}
    </div>
  );
}
