import type { Config } from 'tailwindcss';
import colors from 'tailwindcss/colors';

type Palette = Record<string, string>;

function rgb(hex: string) {
  const channels = hex.slice(1).match(/../g)!;
  return channels.map(channel => parseInt(channel, 16)).join(' ');
}

// Generate theme-aware utilities so hover, focus, group and opacity variants follow the theme too.
function themedPalette(dark: Palette, light: Palette) {
  return Object.fromEntries(Object.entries(light).map(([shade, hex]) => [
    shade, `light-dark(rgb(${rgb(hex)} / <alpha-value>), rgb(${rgb(dark[shade])} / <alpha-value>))`,
  ]));
}

const neutrals = {
  slate: { ...colors.slate, 850: '#172033', 925: '#0d1524' },
  zinc: colors.zinc, gray: colors.gray, neutral: colors.neutral, stone: colors.stone,
};
const accents = {
  amber: colors.amber, blue: colors.blue, cyan: colors.cyan, emerald: colors.emerald,
  fuchsia: colors.fuchsia, green: colors.green, indigo: colors.indigo, lime: colors.lime,
  orange: colors.orange, pink: colors.pink, purple: colors.purple, red: colors.red,
  rose: colors.rose, sky: colors.sky, teal: colors.teal, violet: colors.violet, yellow: colors.yellow,
};
const textColor: Record<string, Palette | string> = {
  white: 'light-dark(rgb(15 23 42 / <alpha-value>), rgb(255 255 255 / <alpha-value>))',
};
const backgroundColor: Record<string, Palette> = {};
const borderColor: Record<string, Palette> = {};
for (const [name, palette] of Object.entries(neutrals)) {
  textColor[name] = themedPalette(palette, {
    50: '#101828', 100: '#172033', 200: '#253247', 300: '#334155',
    400: '#425166', 500: '#49586b', 600: '#526075',
  });
  backgroundColor[name] = themedPalette(palette, {
    600: '#c4cfdb', 700: '#dce4ed', 800: '#ffffff', 900: '#f1f5f9', 950: '#f8fafc',
    ...(name === 'slate' ? { 850: '#ffffff', 925: '#f8fafc' } : {}),
  });
  borderColor[name] = themedPalette(palette, {
    500: '#64748b', 600: '#758498', 700: '#a8b5c4', 800: '#bdc8d4',
  });
}
for (const [name, palette] of Object.entries(accents)) {
  textColor[name] = themedPalette(palette, {
    50: palette[950], 100: palette[950], 200: palette[900], 300: palette[900],
    400: palette[800], 500: palette[800], 600: palette[800],
  });
  backgroundColor[name] = themedPalette(palette, {
    800: palette[200], 900: palette[200], 950: palette[100],
  });
}

const config: Config = {
  content: [
    './pages/**/*.{js,ts,jsx,tsx,mdx}',
    './components/**/*.{js,ts,jsx,tsx,mdx}',
    './features/**/*.{js,ts,jsx,tsx,mdx}',
    './app/**/*.{js,ts,jsx,tsx,mdx}',
  ],
  theme: {
    extend: {
      textColor,
      backgroundColor,
      borderColor,
      colors: {
        slate: {
          850: '#172033',
          925: '#0d1524',
        },
      },
    },
  },
  plugins: [
    // scrollbar-hide utility
    function ({ addUtilities }: { addUtilities: (utilities: Record<string, Record<string, string>>) => void }) {
      addUtilities({
        '.scrollbar-hide': {
          '-ms-overflow-style': 'none',
          'scrollbar-width': 'none',
        },
        '.scrollbar-hide::-webkit-scrollbar': {
          display: 'none',
        },
      });
    },
  ],
};

export default config;
