interface Window {
  /** Meta Pixel, present only when MetaPixel.astro loaded it. */
  fbq?: (...args: unknown[]) => void;
  _fbq?: (...args: unknown[]) => void;
}
