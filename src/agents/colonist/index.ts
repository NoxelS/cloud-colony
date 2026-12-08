import { bootstrap } from "../../runtime/bootstrap.js";

bootstrap(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "The colonist failed.");
  process.exitCode = 1;
});
