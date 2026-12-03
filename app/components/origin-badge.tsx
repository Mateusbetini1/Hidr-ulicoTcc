export const originLabels: Record<string, string> = {
  whatsapp: 'WhatsApp',
  site: 'Site',
  site_triagem: 'Site',
};

export function originLabel(origem: string) {
  return originLabels[origem] ?? origem;
}

function WhatsAppIcon() {
  return (
    <svg viewBox="0 0 512 512" width="18" height="18" aria-hidden="true" focusable="false">
      <rect width="512" height="512" rx="112" fill="#1f8a4e" />
      <path
        d="M256 136c-71 0-120 50-120 108 0 22 7 42 19 59l-15 70 72-18c14 6 29 9 44 9 71 0 120-50 120-110S327 136 256 136Z"
        fill="none"
        stroke="#fff"
        strokeWidth="28"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function SiteIcon() {
  return (
    <svg viewBox="0 0 512 512" width="18" height="18" aria-hidden="true" focusable="false">
      <rect width="512" height="512" rx="112" fill="#2563db" />
      <g fill="none" stroke="#fff" strokeWidth="28">
        <circle cx="256" cy="256" r="124" />
        <ellipse cx="256" cy="256" rx="54" ry="124" />
        <path d="M132 256h248" />
      </g>
    </svg>
  );
}

export function OriginBadge({ origem }: { origem: string }) {
  const whatsapp = origem === 'whatsapp';
  return (
    <span className={`origin-badge ${whatsapp ? 'origin-whatsapp' : 'origin-site'}`}>
      {whatsapp ? <WhatsAppIcon /> : <SiteIcon />}
      {originLabel(origem)}
    </span>
  );
}
