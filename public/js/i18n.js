import { STRINGS } from './locales.js';

export const LANGUAGES = { en: 'English', pt: 'Português', es: 'Español' };
const TAGS = { en: 'en', pt: 'pt-BR', es: 'es' };
const ATTRS = { i18nAria: 'aria-label', i18nTip: 'data-tip', i18nPlaceholder: 'placeholder' };
const SELECTOR = '[data-i18n], [data-i18n-aria], [data-i18n-tip], [data-i18n-placeholder]';

let current = 'en';

export function systemLanguage() {
  const preferred = navigator.languages?.length ? navigator.languages : [navigator.language || 'en'];
  for (const tag of preferred) {
    const code = String(tag).toLowerCase().split('-')[0];
    if (code in LANGUAGES) return code;
  }
  return 'en';
}

export function setLanguage(choice) {
  current = choice in LANGUAGES ? choice : systemLanguage();
  document.documentElement.lang = TAGS[current];
  return current;
}

export function language() {
  return current;
}

export function t(key, vars) {
  const text = STRINGS[current][key] ?? STRINGS.en[key] ?? key;
  return vars ? text.replace(/\{(\w+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match)) : text;
}

export function number(value, max = 0, min = max) {
  return new Intl.NumberFormat(TAGS[current], { minimumFractionDigits: min, maximumFractionDigits: max }).format(value);
}

export function longDate(value) {
  return new Intl.DateTimeFormat(TAGS[current], { dateStyle: 'long' }).format(value);
}

export function translate(root = document) {
  const elements = [...root.querySelectorAll(SELECTOR)];
  if (root.matches?.(SELECTOR)) elements.push(root);
  for (const el of elements) {
    if (el.dataset.i18n) el.textContent = t(el.dataset.i18n);
    for (const [prop, attr] of Object.entries(ATTRS)) {
      if (el.dataset[prop]) el.setAttribute(attr, t(el.dataset[prop]));
    }
  }
}
