#!/usr/bin/env node
import { EX_TEMPFAIL, main } from "./pi-intake.ts";

try {
	process.exitCode = await main(process.argv.slice(2));
} catch {
	process.exitCode = EX_TEMPFAIL;
}
