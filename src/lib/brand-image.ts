/** Light-theme brand colors, for images rendered outside the app's stylesheet. */
export const BRAND_IMAGE_COLORS = {
  background: "#f3e4ca",
  surface: "#fffdf8",
  text: "#2c241f",
  muted: "#6f655b",
  accent: "#df6545",
} as const;

const brandMarkSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect x="6" y="30" width="72" height="66" rx="13" fill="#31bfea"/><rect x="44" y="18" width="70" height="66" rx="13" fill="#df6545"/><path d="M18 49h20M18 59h13M18 69h18" fill="none" stroke="#2c241f" stroke-linecap="round" stroke-width="5"/><path d="M91 40h12M94 50h9M92 60h11" fill="none" stroke="#2c241f" stroke-linecap="round" stroke-width="5"/><path d="M70 42c0-10-8-18-18-18s-18 8-18 18c0 6 3 11 7 14-10 4-17 12-17 22 0 13 11 22 27 22h13c14 0 24-9 24-21 0-10-7-18-17-22 8-1 16-5 22-11-7-3-15-5-23-4Z" fill="#fffaf0"/><circle cx="56" cy="38" r="3.5" fill="#2c241f"/></svg>`;

/** The light brand mark as a data URL that image renderers can embed. */
export const BRAND_MARK_DATA_URL = `data:image/svg+xml;base64,${btoa(brandMarkSvg)}`;

/** The social preview card served for the hosted site's shared links. */
export const SOCIAL_IMAGE = {
  url: "/opengraph-image.png",
  width: 1200,
  height: 630,
  alt: "ReviewDuck.ai: make code review feel like working it out together.",
  type: "image/png",
} as const;

/** The opaque home-screen icon for iOS, which ignores SVG touch icons. */
export const APPLE_TOUCH_ICON = "/apple-icon.png";
