import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode
} from 'react';
import {
  DEFAULT_LOCALE,
  LOCALE_COOKIE,
  LOCALE_MAP,
  MESSAGES,
  parseLocale,
  type Locale,
  type LocaleOption,
  type Messages
} from './messages';

export interface I18nContextValue {
  locale: Locale;
  meta: LocaleOption;
  messages: Messages;
  setLocale: (next: Locale) => void;
  formatDate: (isoString: string) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

function readLocaleCookie(): Locale {
  if (typeof document === 'undefined') return DEFAULT_LOCALE;
  const pairs = document.cookie ? document.cookie.split('; ') : [];
  const prefix = `${LOCALE_COOKIE}=`;
  for (const pair of pairs) {
    if (pair.startsWith(prefix)) {
      try {
        return parseLocale(decodeURIComponent(pair.slice(prefix.length)));
      } catch {
        return parseLocale(pair.slice(prefix.length));
      }
    }
  }
  return DEFAULT_LOCALE;
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(() => readLocaleCookie());

  const meta = LOCALE_MAP[locale];
  const messages = MESSAGES[locale];

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    if (typeof document !== 'undefined') {
      document.cookie = `${LOCALE_COOKIE}=${encodeURIComponent(next)}; Path=/; Max-Age=31536000; SameSite=Lax`;
    }
  }, []);

  useEffect(() => {
    document.documentElement.lang = meta.htmlLang;
    document.title = messages.app.pageTitle;
  }, [meta.htmlLang, messages.app.pageTitle]);

  const formatDate = useCallback(
    (isoString: string) => new Date(isoString).toLocaleString(meta.dateLocale),
    [meta.dateLocale]
  );

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      meta,
      messages,
      setLocale,
      formatDate
    }),
    [locale, meta, messages, setLocale, formatDate]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error('useI18n must be used within an I18nProvider');
  }
  return ctx;
}
