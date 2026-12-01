/** The tab's icon: a French roadside kilometre stone, white with a red cap, carrying `label`
 *  as the stone carries its distance. Drawn here rather than kept as a file, so a board can
 *  put its own count on it. A stand-in until the icon is the repo's own avatar. */
export function setIcon(label: string) {
  const short = label.length <= 2;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
<path d="M4 31V13a12 12 0 0 1 24 0v18z" fill="#fafaf9"/>
<path d="M4 13a12 12 0 0 1 24 0z" fill="#dc2626"/>
<path d="M4 31V13a12 12 0 0 1 24 0v18z" fill="none" stroke="#44403c" stroke-width="2"/>
<text x="16" y="${short ? 28 : 27}" font-family="system-ui,sans-serif" font-weight="700" font-size="${short ? 14 : 10.5}" text-anchor="middle" fill="#1c1917">${label}</text>
</svg>`;
  let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) {
    link = document.createElement('link');
    link.rel = 'icon';
    document.head.append(link);
  }
  link.href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
