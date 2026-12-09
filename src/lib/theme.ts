export type AppTheme = 'obsidian' | 'tokyo' | 'catppuccin' | 'alabaster' | 'rose' | 'sage';

export interface ThemeOption {
  id: AppTheme;
  label: string;
  labelEn: string;
  subtitle: string;
  description: string;
  descriptionEn: string;
  group: 'dark' | 'light';
  swatchBg: string;
  swatchSidebar: string;
  swatchCard: string;
  swatchAccent: string;
  swatchText: string;
  swatchGreen: string;
  swatchYellow: string;
  isLight: boolean;
}

export const THEME_OPTIONS: ThemeOption[] = [
  {
    id: 'obsidian',
    label: '黑曜极夜',
    labelEn: 'Obsidian Dark',
    subtitle: 'Linear Dark',
    description: '纯净深炭黑与电光靛蓝，细腻克制的现代桌面质感',
    descriptionEn: 'Pure obsidian charcoal with electric indigo accent, refined Linear-inspired finish',
    group: 'dark',
    swatchBg: '#0d0f13',
    swatchSidebar: '#13161d',
    swatchCard: '#1a1e28',
    swatchAccent: '#5b7cfa',
    swatchText: '#edf0f7',
    swatchGreen: '#34d399',
    swatchYellow: '#fbbf24',
    isLight: false,
  },
  {
    id: 'tokyo',
    label: '东京夜色',
    labelEn: 'Tokyo Night',
    subtitle: 'Tokyo Night',
    description: '深邃夜蓝与星河霓虹蓝紫，经典人气 IDE 暗色美学',
    descriptionEn: 'Deep midnight indigo paired with vibrant neon sky blue, classic IDE aesthetic',
    group: 'dark',
    swatchBg: '#16161e',
    swatchSidebar: '#1a1b26',
    swatchCard: '#24283b',
    swatchAccent: '#7aa2f7',
    swatchText: '#c0caf5',
    swatchGreen: '#9ece6a',
    swatchYellow: '#e0af68',
    isLight: false,
  },
  {
    id: 'catppuccin',
    label: '摩卡微醺',
    labelEn: 'Catppuccin Mocha',
    subtitle: 'Catppuccin Mocha',
    description: '丝绒暖暗底色与柔和薰衣草紫，低对比不刺眼',
    descriptionEn: 'Velvety warm dark surfaces with pastel lavender highlights for long sessions',
    group: 'dark',
    swatchBg: '#181825',
    swatchSidebar: '#1e1e2e',
    swatchCard: '#2a2b3d',
    swatchAccent: '#cba6f7',
    swatchText: '#cdd6f4',
    swatchGreen: '#a6e3a1',
    swatchYellow: '#f9e2af',
    isLight: false,
  },
  {
    id: 'alabaster',
    label: '苹果极简白',
    labelEn: 'Alabaster Light',
    subtitle: 'macOS Light',
    description: '珍珠浅灰侧栏、纯白微阴影卡片与经典苹果蓝，通透干净',
    descriptionEn: 'Pearl-gray sidebar, elevated crisp white cards, and classic macOS blue',
    group: 'light',
    swatchBg: '#ffffff',
    swatchSidebar: '#f3f4f7',
    swatchCard: '#ffffff',
    swatchAccent: '#007aff',
    swatchText: '#111827',
    swatchGreen: '#15803d',
    swatchYellow: '#b45309',
    isLight: true,
  },
  {
    id: 'rose',
    label: '玫瑰晨曦',
    labelEn: 'Rosé Pine Dawn',
    subtitle: 'Rosé Pine Dawn',
    description: '温润奶油白与淡雅灰紫玫瑰点缀，精致护眼浅色',
    descriptionEn: 'Warm editorial cream paper surfaces with muted iris rose accents',
    group: 'light',
    swatchBg: '#faf4ed',
    swatchSidebar: '#f2e9e1',
    swatchCard: '#fffaf3',
    swatchAccent: '#907aa9',
    swatchText: '#575279',
    swatchGreen: '#286983',
    swatchYellow: '#ea9d34',
    isLight: true,
  },
  {
    id: 'sage',
    label: '松烟浅绿',
    labelEn: 'Matcha Sage',
    subtitle: 'Matcha Sage',
    description: '柔和薄荷松烟白配森林翡翠绿，清爽低蓝光护眼',
    descriptionEn: 'Soft botanical mint surfaces with forest emerald accent for eye comfort',
    group: 'light',
    swatchBg: '#f6faf7',
    swatchSidebar: '#ebf2ed',
    swatchCard: '#ffffff',
    swatchAccent: '#16805c',
    swatchText: '#1b2b24',
    swatchGreen: '#15803d',
    swatchYellow: '#b45309',
    isLight: true,
  },
];

const STORAGE_KEY = 'servicedeck-theme';

const LEGACY_MAP: Record<string, AppTheme> = {
  dark: 'obsidian',
  slate: 'tokyo',
  light: 'alabaster',
  warm: 'rose',
};

const VALID_THEMES = new Set<AppTheme>([
  'obsidian',
  'tokyo',
  'catppuccin',
  'alabaster',
  'rose',
  'sage',
]);

export function normalizeTheme(raw: string | null | undefined): AppTheme {
  if (!raw) return 'obsidian';
  if (VALID_THEMES.has(raw as AppTheme)) return raw as AppTheme;
  if (LEGACY_MAP[raw]) return LEGACY_MAP[raw];
  return 'obsidian';
}

export function getSavedTheme(): AppTheme {
  try {
    return normalizeTheme(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return 'obsidian';
  }
}

export function applyTheme(theme: AppTheme): void {
  const normalized = normalizeTheme(theme);
  const html = document.documentElement;
  html.dataset.theme = normalized;
  const opt = THEME_OPTIONS.find((t) => t.id === normalized);
  const isLight = Boolean(opt?.isLight);
  html.classList.toggle('dark', !isLight);
  try {
    window.localStorage.setItem(STORAGE_KEY, normalized);
  } catch {
    // ignore
  }
}

/* ============================================================================
   UI Font Scale, Log Console Font Size & Low-DPI Crispness Settings
   ============================================================================ */

export interface DisplayTypography {
  uiScale: number;
  logFontSize: number;
  crispText: boolean;
}

export interface UiScalePreset {
  scale: number;
  label: string;
  labelEn: string;
  hint: string;
  hintEn: string;
}

export const UI_SCALE_PRESETS: UiScalePreset[] = [
  { scale: 0.92, label: '紧凑', labelEn: 'Compact', hint: '高分屏信息密集', hintEn: 'Dense HiDPI' },
  { scale: 1.0, label: '标准', labelEn: 'Default', hint: '默认 · 高分屏', hintEn: 'Standard' },
  { scale: 1.15, label: '舒适', labelEn: 'Comfort', hint: '1080p 推荐', hintEn: '1080p Recommended' },
  { scale: 1.25, label: '大字号', labelEn: 'Large', hint: '低分屏清晰', hintEn: 'Low-DPI Clear' },
  { scale: 1.4, label: '超大', labelEn: 'X-Large', hint: '低分屏 / 护眼', hintEn: 'Extra Large' },
];

export const DEFAULT_TYPOGRAPHY: DisplayTypography = {
  uiScale: 1.0,
  logFontSize: 13,
  crispText: false,
};

const TYPOGRAPHY_STORAGE_KEY = 'servicedeck-typography';

function clampNumber(val: unknown, min: number, max: number, fallback: number): number {
  const num = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num * 100) / 100));
}

export function normalizeTypography(raw: Partial<DisplayTypography> | null | undefined): DisplayTypography {
  return {
    uiScale: clampNumber(raw?.uiScale, 0.85, 1.55, DEFAULT_TYPOGRAPHY.uiScale),
    logFontSize: clampNumber(raw?.logFontSize, 10.5, 22, DEFAULT_TYPOGRAPHY.logFontSize),
    crispText: Boolean(raw?.crispText),
  };
}

export function getSavedTypography(): DisplayTypography {
  try {
    const raw = window.localStorage.getItem(TYPOGRAPHY_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_TYPOGRAPHY };
    return normalizeTypography(JSON.parse(raw) as Partial<DisplayTypography>);
  } catch {
    return { ...DEFAULT_TYPOGRAPHY };
  }
}

export function applyTypography(typography: DisplayTypography): void {
  const normalized = normalizeTypography(typography);
  const html = document.documentElement;
  html.style.setProperty('--ui-font-scale', String(normalized.uiScale));
  html.style.setProperty('--log-font-size', `${normalized.logFontSize}px`);
  html.dataset.crispText = normalized.crispText ? 'true' : 'false';
  try {
    window.localStorage.setItem(TYPOGRAPHY_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // ignore
  }
}

/* ============================================================================
   Motion Preference (Fluid Expressive vs Reduced / Low-Spec Mode)
   ============================================================================ */

export type MotionPreference = 'fluid' | 'reduced';

const MOTION_STORAGE_KEY = 'servicedeck-motion';

export function normalizeMotionPreference(raw: string | null | undefined): MotionPreference {
  if (raw === 'reduced') return 'reduced';
  if (raw === 'fluid') return 'fluid';
  try {
    if (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      return 'reduced';
    }
  } catch {
    // ignore
  }
  return 'fluid';
}

export function getSavedMotionPreference(): MotionPreference {
  try {
    return normalizeMotionPreference(window.localStorage.getItem(MOTION_STORAGE_KEY));
  } catch {
    return 'fluid';
  }
}

export function applyMotionPreference(mode: MotionPreference): void {
  const normalized: MotionPreference = mode === 'reduced' ? 'reduced' : 'fluid';
  document.documentElement.dataset.motion = normalized;
  try {
    window.localStorage.setItem(MOTION_STORAGE_KEY, normalized);
  } catch {
    // ignore
  }
}

/* ============================================================================
   Material 3 Accent Seed (Dynamic Primary Tonal Tint across All 6 Themes)
   ============================================================================ */

export type AccentSeed = 'theme' | 'indigo' | 'violet' | 'teal' | 'amber' | 'rose';

export interface AccentSeedOption {
  id: AccentSeed;
  label: string;
  labelEn: string;
  swatch: string;
}

export const ACCENT_SEED_OPTIONS: AccentSeedOption[] = [
  { id: 'theme', label: '跟随主题', labelEn: 'Theme Default', swatch: '' },
  { id: 'indigo', label: '靛蓝', labelEn: 'Indigo', swatch: '#5b7cfa' },
  { id: 'violet', label: '丁香紫', labelEn: 'Violet', swatch: '#9b72f2' },
  { id: 'teal', label: '松石青', labelEn: 'Teal', swatch: '#14b8a6' },
  { id: 'amber', label: '琥珀橙', labelEn: 'Amber', swatch: '#f59e0b' },
  { id: 'rose', label: '玫瑰红', labelEn: 'Rose', swatch: '#f43f5e' },
];

const ACCENT_SEED_STORAGE_KEY = 'servicedeck-accent-seed';
const VALID_ACCENT_SEEDS = new Set<AccentSeed>([
  'theme',
  'indigo',
  'violet',
  'teal',
  'amber',
  'rose',
]);

export function normalizeAccentSeed(raw: string | null | undefined): AccentSeed {
  if (raw && VALID_ACCENT_SEEDS.has(raw as AccentSeed)) {
    return raw as AccentSeed;
  }
  return 'theme';
}

export function getSavedAccentSeed(): AccentSeed {
  try {
    return normalizeAccentSeed(window.localStorage.getItem(ACCENT_SEED_STORAGE_KEY));
  } catch {
    return 'theme';
  }
}

export function applyAccentSeed(seed: AccentSeed): void {
  const normalized = normalizeAccentSeed(seed);
  const html = document.documentElement;
  if (normalized === 'theme') {
    delete html.dataset.accentSeed;
  } else {
    html.dataset.accentSeed = normalized;
  }
  try {
    window.localStorage.setItem(ACCENT_SEED_STORAGE_KEY, normalized);
  } catch {
    // ignore
  }
}
