import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import { createTypeScriptImportResolver } from 'eslint-import-resolver-typescript';
import { flatConfigs as importX } from 'eslint-plugin-import-x';
import jsdoc from 'eslint-plugin-jsdoc';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/** Reactの部品とAPI routeのハンドラー（大文字で始まる関数）は、引数の形が決まっているので@paramと@returnsを求めない */
const paramContexts = [
  'FunctionDeclaration:not([id.name=/^[A-Z]/])',
  'VariableDeclarator:not([id.name=/^[A-Z]/]) > ArrowFunctionExpression',
  'VariableDeclarator:not([id.name=/^[A-Z]/]) > FunctionExpression',
  'MethodDefinition > FunctionExpression',
];

/** Next.jsのrouteの設定（dynamicなど）は名前で意味が決まっているので、exportする変数のうちこれらは除く */
const EXPORTED_VARIABLES =
  'VariableDeclaration:not(:has(VariableDeclarator[id.name=/^(dynamic|revalidate|runtime|metadata|viewport)$/]))';

/**
 * jsdoc/require-jsdocの設定を作る。
 *
 * @param variables `/** *\/`を求める変数の宣言のセレクター
 * @returns 規則の設定
 */
const requireJsdocOptions = (variables) => ({
  publicOnly: true,
  require: {
    FunctionDeclaration: true,
    ClassDeclaration: true,
    MethodDefinition: true,
    ArrowFunctionExpression: true,
    FunctionExpression: true,
  },
  contexts: [
    'TSInterfaceDeclaration',
    'TSEnumDeclaration',
    // z.inferの型はスキーマの説明を見る
    "TSTypeAliasDeclaration:not([typeAnnotation.typeName.left.name='z'][typeAnnotation.typeName.right.name='infer'])",
    variables,
  ],
});

/**
 * 画面の文言のファイル（`*-messages.ts`）の規則。文字列の定数は値が文言そのもので、どの画面の文言かは
 * ファイルの先頭のコメントにまとめて書くので、個々の`/** *\/`を求めない（関数・型・オブジェクトの定数には求める）。
 *
 * @param files 対象のファイルのglob。設定ファイルのあるディレクトリからの相対パス
 * @returns flat configの1項目
 */
export const tsdocMessageRules = (files) => ({
  files,
  rules: {
    'jsdoc/require-jsdoc': [
      'error',
      requireJsdocOptions(
        `${EXPORTED_VARIABLES}:not(:has(VariableDeclarator > Literal.init)):not(:has(VariableDeclarator > TemplateLiteral.init))`,
      ),
    ],
  },
});

/**
 * コメント（TSDoc）の規則（決まりはdocs/development.mdの「コメントの書き方」）。
 * テスト、テスト用の補助、ツールの設定ファイルは対象にしない。
 */
const tsdocRules = {
  files: ['**/*.{ts,tsx}'],
  ignores: [
    '**/*.test.{ts,tsx}',
    '**/*.d.ts',
    '**/testing/**',
    '**/*.config.{ts,mts}',
    // deployの導入・mirakcのテストが使う補助
    '**/deploy/install/harness.ts',
    '**/deploy/mirakc/test-helpers.ts',
  ],
  plugins: { jsdoc },
  settings: { jsdoc: { mode: 'typescript' } },
  rules: {
    'jsdoc/require-file-overview': [
      'error',
      { tags: { module: { mustExist: true, preventDuplicates: true, initialCommentsOnly: true } } },
    ],
    'jsdoc/require-jsdoc': ['error', requireJsdocOptions(EXPORTED_VARIABLES)],
    'jsdoc/require-param': [
      'error',
      { contexts: paramContexts, checkDestructured: false, checkDestructuredRoots: true },
    ],
    'jsdoc/require-returns': ['error', { contexts: paramContexts }],
    'jsdoc/require-throws': ['error', { contexts: paramContexts }],
    'jsdoc/require-param-description': 'error',
    'jsdoc/require-returns-description': 'error',
    'jsdoc/check-param-names': ['error', { checkDestructured: false }],
    'jsdoc/check-tag-names': 'error',
    'jsdoc/no-types': 'error',
    'jsdoc/empty-tags': 'error',
    'jsdoc/no-multi-asterisks': 'error',
  },
};

/** 共通の規則。webは apps/web/eslint.config.mjs でNext.jsの規則を重ねる */
export const base = tseslint.config(
  {
    ignores: [
      '**/node_modules/',
      '**/dist/',
      '**/.next/',
      '**/coverage/',
      '**/migrations/',
      '**/next-env.d.ts',
      // openapi-typescriptが作る（pnpm run mirakc:types）
      '**/mirakc/openapi-types.d.ts',
    ],
  },

  js.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    extends: [tseslint.configs.strictTypeChecked, tseslint.configs.stylisticTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/restrict-template-expressions': [
        'error',
        { allowNumber: true, allowBoolean: true },
      ],
    },
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { globals: globals.node },
  },

  importX.recommended,
  importX.typescript,
  {
    settings: {
      'import-x/resolver-next': [createTypeScriptImportResolver({ alwaysTryTypes: true })],
    },
    rules: {
      'import-x/no-cycle': 'error',
      'import-x/no-duplicates': 'error',
      // TypeScriptが解決を検査する
      'import-x/no-unresolved': 'off',
    },
  },

  {
    files: ['**/*.test.ts'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
    },
  },

  tsdocRules,

  prettier,
);

export default base;
