import nextVitals from 'eslint-config-next/core-web-vitals';
import { base, tsdocMessageRules } from '../../eslint.config.mjs';

const config = [...base, ...nextVitals, tsdocMessageRules(['src/lib/*-messages.ts'])];

export default config;
