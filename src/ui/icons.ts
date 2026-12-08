function svg(body: string, size = 14, extraAttrs = ""): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"${extraAttrs ? ` ${extraAttrs}` : ""}>${body}</svg>`;
}

export const icons = {
  brandMark(size = 16): string {
    return `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="1" y="1" width="14" height="14" rx="4" fill="currentColor" fill-opacity="0.12" stroke="currentColor" stroke-width="1.3"/>
      <circle cx="5" cy="5.5" r="1.4" fill="currentColor"/>
      <circle cx="11" cy="4.8" r="1.2" fill="var(--cx-gpt, #10a37f)"/>
      <circle cx="11" cy="8.2" r="1.2" fill="var(--cx-accent, #3a83f7)"/>
      <circle cx="11" cy="11.5" r="1.2" fill="var(--cx-claude, #c8724e)"/>
      <path d="M6.4 5.5H8.2C9 5.5 9.2 4.8 9.8 4.8M6.2 6.2L8.4 7.9C8.8 8.2 9.2 8.2 9.8 8.2M5.7 6.7L8 10.7C8.4 11.3 9 11.5 9.8 11.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>
    </svg>`;
  },

  plus: (size = 14) => svg(`<path d="M8 3.2v9.6M3.2 8h9.6"/>`, size),
  settings: (size = 14) =>
    svg(
      `<circle cx="8" cy="8" r="2.2"/><path d="M8 1.8v1.4M8 12.8v1.4M3.6 3.6l1 1M11.4 11.4l1 1M1.8 8h1.4M12.8 8h1.4M3.6 12.4l1-1M11.4 4.6l1-1"/>`,
      size,
    ),
  refresh: (size = 14) =>
    svg(
      `<path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7"/><path d="M13.8 2.4v2.8h-2.8"/>`,
      size,
    ),
  check: (size = 14) => svg(`<path d="M3.2 8.4 6.5 11.6 12.8 4.6"/>`, size),
  x: (size = 14) => svg(`<path d="M4 4l8 8M12 4l-8 8"/>`, size),
  chevronDown: (size = 14) => svg(`<path d="M4 6l4 4 4-4"/>`, size),
  chevronRight: (size = 14) => svg(`<path d="M6 4l4 4-4 4"/>`, size),
  terminal: (size = 14) =>
    svg(
      `<rect x="1.8" y="2.6" width="12.4" height="10.8" rx="2"/><path d="M4.5 6.3 6.8 8.2 4.5 10.1M8 10.2h3.2"/>`,
      size,
    ),
  file: (size = 14) =>
    svg(
      `<path d="M4 2h5.2l3.3 3.3V14H4V2z"/><path d="M9 2v3.5h3.5"/>`,
      size,
    ),
  send: (size = 14) =>
    svg(`<path d="M13.8 2.2 7.2 8.8M13.8 2.2 9.6 13.8 7.2 8.8 2.2 6.4 13.8 2.2z"/>`, size),
  stop: (size = 14) =>
    svg(`<rect x="4" y="4" width="8" height="8" rx="1.4" fill="currentColor" stroke="none"/>`, size),
  rotateCcw: (size = 14) =>
    svg(
      `<path d="M2.5 8a5.5 5.5 0 1 0 1.5-3.8"/><path d="M2.2 2.4v2.8H5"/>`,
      size,
    ),
  sliders: (size = 14) =>
    svg(
      `<path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/><circle cx="5.5" cy="4.5" r="1.3" fill="var(--cx-card, #fff)"/><circle cx="10.5" cy="8" r="1.3" fill="var(--cx-card, #fff)"/><circle cx="6.5" cy="11.5" r="1.3" fill="var(--cx-card, #fff)"/>`,
      size,
    ),
  shield: (size = 14) =>
    svg(
      `<path d="M8 1.8 13 3.8v4c0 3.1-2.1 5.3-5 6.4-2.9-1.1-5-3.3-5-6.4v-4L8 1.8z"/><path d="M5.8 8.1 7.3 9.6 10.4 6.4"/>`,
      size,
    ),
  search: (size = 14) =>
    svg(`<circle cx="7" cy="7" r="4.3"/><path d="M10.4 10.4 13.6 13.6"/>`, size),
  wrench: (size = 14) =>
    svg(
      `<path d="M9.7 2.5a3.4 3.4 0 0 0-3.9 4.7L2.6 10.4a1.3 1.3 0 0 0 1.8 1.8l3.2-3.2a3.4 3.4 0 0 0 4.7-3.9l-2 2-1.8-1.8 2-2z"/>`,
      size,
    ),
  trash: (size = 14) =>
    svg(
      `<path d="M2.8 4.4h10.4M6 4.4V2.8h4v1.6M4.4 4.4l.6 8.8h6l.6-8.8"/>`,
      size,
    ),
  alertTriangle: (size = 14) =>
    svg(
      `<path d="M8 2.2 14 13H2L8 2.2z"/><path d="M8 6.4v3.2M8 11.4h.01"/>`,
      size,
    ),
  clock: (size = 14) =>
    svg(`<circle cx="8" cy="8" r="5.6"/><path d="M8 4.8V8l2.2 1.4"/>`, size),
  sparkles: (size = 14) =>
    svg(
      `<path d="M8 2l1.2 3.3L12.5 6.5 9.2 7.7 8 11 6.8 7.7 3.5 6.5 6.8 5.3 8 2z"/><path d="M12.6 10.5l.5 1.3 1.3.5-1.3.5-.5 1.3-.5-1.3-1.3-.5 1.3-.5.5-1.3z"/>`,
      size,
    ),
  server: (size = 14) =>
    svg(
      `<rect x="2.2" y="2.4" width="11.6" height="4.5" rx="1.2"/><rect x="2.2" y="9.1" width="11.6" height="4.5" rx="1.2"/><path d="M4.6 4.6h.01M4.6 11.3h.01M7.2 4.6h4M7.2 11.3h4"/>`,
      size,
    ),
  checkCircle: (size = 14) =>
    svg(
      `<circle cx="8" cy="8" r="5.6"/><path d="M5.5 8.1 7.2 9.8 10.6 6.2"/>`,
      size,
    ),
  xCircle: (size = 14) =>
    svg(
      `<circle cx="8" cy="8" r="5.6"/><path d="M6 6l4 4M10 6l-4 4"/>`,
      size,
    ),
  bell: (size = 14) =>
    svg(
      `<path d="M4.2 6.8a3.8 3.8 0 0 1 7.6 0c0 3 1.2 4.3 1.7 4.9H2.5c.5-.6 1.7-1.9 1.7-4.9z"/><path d="M6.6 13.4a1.5 1.5 0 0 0 2.8 0"/>`,
      size,
    ),
};
