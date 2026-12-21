import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rename, writeFile } from "node:fs/promises";
import path from "node:path";

// Amplify's output directory is app-wide. Leave the regular Node/Docker build alone.
if (process.env.OPS_AMPLIFY_PREVIEW === "true") {
  const { packageServer } = await import("@aws-amplifygen3/adapter-nodejs");
  const dist = path.resolve("dist");
  const staging = await mkdtemp(path.resolve(".preview-build-"));
  const projectRoot = path.join(staging, "runtime");
  await mkdir(projectRoot);
  // Only stage compiled code and locked runtime packages. Do not trace Vite's
  // development imports or copy the checkout, local data or .env files.
  for (const name of ["package.json", "package-lock.json"]) {
    await cp(name, path.join(projectRoot, name));
  }
  execFileSync(process.execPath, [process.env.npm_execpath, "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: projectRoot, stdio: "inherit",
  });
  await cp(path.join(dist, "index.js"), path.join(projectRoot, "dist/index.js"));
  await cp(path.join(dist, "public"), path.join(projectRoot, "dist/public"), { recursive: true });
  await writeFile(path.join(projectRoot, "start.mjs"),
    'process.env.NODE_ENV = "production";\nawait import("./dist/index.js");\n');
  const outputDir = path.join(staging, "artifact");
  await packageServer({
    projectRoot,
    outputDir,
    trace: false,
    servers: { web: { entrypoint: "start.mjs" } },
  });
  await rename(dist, path.join(staging, "original"));
  await rename(outputDir, dist);
}
