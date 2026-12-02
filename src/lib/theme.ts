export type AppTheme = 'dark' | 'light' | 'slate' | 'warm';

export interface ThemeOption {
  id: AppTheme;
  label: string;
  description: string;
  swatchBg: string;
  swatchSidebar: string;
  swatchAccent: string;
  isLight: boolean;
}

export const THEME_OPTIONS: ThemeOption[] = [
  {
    id: 'dark',
    label: '暗夜深黑',
    description: '经典 JetBrains 深色高对比',
    swatchBg: '#141518',
    swatchSidebar: '#1c1e24',
    swatchAccent: '#3574f0',
    isLight: false,
  },
  {
    id: 'slate',
    label: '护眼柔蓝',
    description: '柔和蓝灰深色，长时间看日志更舒适',
    swatchBg: '#0f1623',
    swatchSidebar: '#182234',
    swatchAccent: '#38bdf8',
    isLight: false,
  },
  {
    id: 'light',
    label: '极简浅色',
    description: '清爽明亮浅色，日间办公清晰通透',
    swatchBg: '#fafbfd',
    swatchSidebar: '#f1f4f8',
    swatchAccent: '#2563eb',
    isLight: true,
  },
  {
    id: 'warm',
    label: '暖纸护眼',
    description: '米白暖色调，柔和低蓝光护眼',
    swatchBg: '#faf6ec',
    swatchSidebar: '#f1eadb',
    swatchAccent: '#2563eb',
    isLight: true,
  },
];

const STORAGE_KEY = 'servicedeck-theme';

export function getSavedTheme(): AppTheme {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === 'dark' || raw === 'light' || raw === 'slate' || raw === 'warm') {
      return raw;
    }
  } catch {
    // ignore
  }
  return 'dark';
}

export function applyTheme(theme: AppTheme): void {
  const html = document.documentElement;
  html.dataset.theme = theme;
  const isLight = theme === 'light' || theme === 'warm';
  html.classList.toggle('dark', !isLight);
  try {
    window.localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // ignore
  }
}
