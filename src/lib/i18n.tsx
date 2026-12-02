import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';

export type AppLocale = 'zh' | 'en';

const LOCALE_STORAGE_KEY = 'servicedeck-locale';

export function normalizeLocale(raw: string | null | undefined): AppLocale {
  if (raw === 'en' || raw === 'en-US') return 'en';
  return 'zh';
}

export function getSavedLocale(): AppLocale {
  try {
    return normalizeLocale(window.localStorage.getItem(LOCALE_STORAGE_KEY));
  } catch {
    return 'zh';
  }
}

export function applyLocale(locale: AppLocale): void {
  const normalized = normalizeLocale(locale);
  document.documentElement.lang = normalized === 'en' ? 'en' : 'zh-CN';
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, normalized);
  } catch {
    // ignore
  }
}

interface LocaleContextValue {
  locale: AppLocale;
  isEn: boolean;
  setLocale: (next: AppLocale) => void;
  tr: (zh: string, en: string) => string;
}

const LocaleContext = createContext<LocaleContextValue>({
  locale: 'zh',
  isEn: false,
  setLocale: () => {},
  tr: (zh) => zh,
});

export const LocaleProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [locale, setLocaleState] = useState<AppLocale>(() => getSavedLocale());

  useEffect(() => {
    applyLocale(locale);
  }, [locale]);

  const setLocale = useCallback((next: AppLocale) => {
    setLocaleState(normalizeLocale(next));
  }, []);

  const tr = useCallback(
    (zh: string, en: string) => (locale === 'en' ? en : zh),
    [locale]
  );

  const value = useMemo(
    () => ({
      locale,
      isEn: locale === 'en',
      setLocale,
      tr,
    }),
    [locale, setLocale, tr]
  );

  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>;
};

export function useI18n(): LocaleContextValue {
  return useContext(LocaleContext);
}
