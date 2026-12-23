const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const outDir = path.join(rootDir, 'dist-npm');

async function main() {
  const rootPkg = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')
  );

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const cliOut = path.join(outDir, 'cli.js');
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'server', 'src', 'cli.ts')],
    outfile: cliOut,
    bundle: true,
    minify: true,
    sourcemap: false,
    platform: 'node',
    format: 'cjs',
    banner: { js: '#!/usr/bin/env node' },
  });
  fs.chmodSync(cliOut, 0o755);

  const rawBase = 'https://raw.githubusercontent.com/friedcodeau/code-gate/main/';
  const blobBase = 'https://github.com/friedcodeau/code-gate/blob/main/';
  const readme = fs
    .readFileSync(path.join(rootDir, 'README.md'), 'utf8')
    .replace(/!\[([^\]]*)\]\((?!https?:\/\/)([^)]+)\)/g, `![$1](${rawBase}$2)`)
    .replace(/(?<!!)\[([^\]]+)\]\((?!https?:\/\/|#)([^)]+)\)/g, `[$1](${blobBase}$2)`);
  fs.writeFileSync(path.join(outDir, 'README.md'), readme, 'utf8');
  fs.copyFileSync(path.join(rootDir, 'LICENSE'), path.join(outDir, 'LICENSE'));

  const npmPkg = {
    name: '@friedcodeau/code-gate',
    version: rootPkg.version,
    description:
      'Deterministic AI code quality gate CLI — catches hardcoded secrets, hallucinated imports, unsafe code, and semantic bugs in pre-commit and CI.',
    license: rootPkg.license,
    author: rootPkg.author,
    repository: rootPkg.repository,
    bugs: rootPkg.bugs,
    homepage: rootPkg.homepage,
    keywords: rootPkg.keywords,
    bin: {
      'code-gate': './cli.js',
      'ai-quality-gate': './cli.js',
    },
    files: ['cli.js', 'README.md', 'LICENSE'],
    engines: {
      node: '>=18.0.0',
    },
    publishConfig: {
      access: 'public',
    },
  };

  fs.writeFileSync(
    path.join(outDir, 'package.json'),
    JSON.stringify(npmPkg, null, 2) + '\n',
    'utf8'
  );
  console.log(`Built @friedcodeau/code-gate@${rootPkg.version} in ${outDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
