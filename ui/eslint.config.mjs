import nextCoreWebVitals from 'eslint-config-next/core-web-vitals';

const eslintConfig = [
  ...nextCoreWebVitals,
  {
    // eslint-config-next 16 turns on eslint-plugin-react-hooks 7's React Compiler rules. They
    // flag ~156 existing patterns (mostly setState inside effects) that work as intended without
    // the compiler. Adopting them is its own change; until then lint checks what it did on 15.
    rules: {
      'react-hooks/set-state-in-effect': 'off',
      'react-hooks/refs': 'off',
      'react-hooks/immutability': 'off',
      'react-hooks/preserve-manual-memoization': 'off',
    },
  },
  {
    ignores: ['.next/**', 'node_modules/**'],
  },
];

export default eslintConfig;
