// Start file for AWS Amplify only (see amplify.jsonc). The flag turns on the rules in server/amplify.ts.
process.env.OPS_HOST = "amplify";
await import("./dist/index.js");
