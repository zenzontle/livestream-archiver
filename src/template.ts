export type TemplateVars = Record<string, string | undefined>;

/** Replaces {name} placeholders; unknown names are left as written. */
export function render(template: string, vars: TemplateVars): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) => vars[name] ?? match);
}

/** YYYYMMDD (yt-dlp's upload_date) → YYYY-MM-DD. */
export function formatUploadDate(value: string | undefined): string | undefined {
  const match = value ? /^(\d{4})(\d{2})(\d{2})$/.exec(value) : null;
  return match ? `${match[1]}-${match[2]}-${match[3]}` : undefined;
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value) <= maxBytes) return value;
  let result = '';
  let bytes = 0;
  for (const char of value) {
    const size = Buffer.byteLength(char);
    if (bytes + size > maxBytes) break;
    result += char;
    bytes += size;
  }
  return result;
}

// YouTube rejects titles over 100 characters, descriptions over 5000 bytes, and either with < or >.
export function youtubeTitle(value: string): string {
  const cleaned = value.replace(/[<>]/g, '').replace(/\s+/g, ' ').trim() || 'Livestream recording';
  return [...cleaned].slice(0, 100).join('').trim();
}

export function youtubeDescription(value: string): string {
  return truncateUtf8(value.replace(/[<>]/g, ''), 5000);
}
