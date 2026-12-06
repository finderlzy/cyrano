// 配音页用的小图标，一律内联画，不依赖外部字体。
const paths = {
  video: 'M2 4.5h8.5v7H2zM10.5 7l3.5-2v6l-3.5-2',
  subtitle: 'M2 3.5h12v9H2zM4.5 8h2M8 8h3.5M4.5 10.5h4M10 10.5h1.5',
  audio: 'M8 2.5a2 2 0 0 1 2 2v3a2 2 0 0 1-4 0v-3a2 2 0 0 1 2-2zM4 7.5a4 4 0 0 0 8 0M8 11.5v2',
  script: 'M4 2h5.5L13 5.5V14H4zM9.5 2v3.5H13M6 8.5h5M6 11h5',
  play: 'M5 3.5v9l7-4.5z',
  refresh: 'M13 4v3.5H9.5M3 12V8.5h3.5M12.4 7A4.5 4.5 0 0 0 4.2 5.2L3 8.5M3.6 9A4.5 4.5 0 0 0 11.8 10.8L13 7.5',
  check: 'M3.5 8.5l3 3 6-6.5',
  down: 'M4 6l4 4 4-4',
  up: 'M4 10l4-4 4 4',
  download: 'M8 2.5v8M4.5 7.5L8 11l3.5-3.5M3 13.5h10',
} as const

export type IconName = keyof typeof paths

export function Icon({ name, size = 14 }: { name: IconName; size?: number }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="dub-icon">
      <path d={paths[name]} />
    </svg>
  )
}
