import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { migratePersonal } from "../../server/db/personal-migration";

const sql = postgres(process.env.DATABASE_URL!, { max: 1 });
const db = drizzle(sql);
const root = mkdtempSync(join(tmpdir(), "dokploy-upstream-"));
const release = JSON.parse(
	readFileSync("packages/server/src/personal-release.json", "utf8"),
);
const seedVersion =
	process.env.PREVIOUS_PERSONAL_RELEASE || release.upstreamCommit;
const extract = (folder: string) => {
	const destination = join(root, folder);
	const source = `apps/dokploy/${folder}`;
	const journal = execFileSync("git", [
		"show",
		`${seedVersion}:${source}/meta/_journal.json`,
	]);
	mkdirSync(join(destination, "meta"), { recursive: true });
	writeFileSync(join(destination, "meta/_journal.json"), journal);
	for (const entry of JSON.parse(journal.toString()).entries) {
		writeFileSync(
			join(destination, `${entry.tag}.sql`),
			execFileSync("git", [
				"show",
				`${seedVersion}:${source}/${entry.tag}.sql`,
			]),
		);
	}
	return destination;
};
try {
	await migrate(db, { migrationsFolder: extract("drizzle") });
	if (process.env.PREVIOUS_PERSONAL_RELEASE) {
		await migrate(db, {
			migrationsFolder: extract("personal-migrations"),
			migrationsTable: "__personal_migrations",
		});
	}
	const ledger = async () => ({
		upstream:
			await sql`select hash, created_at from drizzle.__drizzle_migrations order by id`,
		personal:
			await sql`select hash, created_at from drizzle.__personal_migrations order by id`,
	});
	const before =
		await sql`select hash, created_at from drizzle.__drizzle_migrations order by id`;
	const priorPersonal = process.env.PREVIOUS_PERSONAL_RELEASE
		? await sql`select hash, created_at from drizzle.__personal_migrations order by id`
		: [];
	await sql`create table personal_upgrade_sentinel (value text not null)`;
	await sql`insert into personal_upgrade_sentinel values ('preserved')`;
	process.chdir("apps/dokploy");
	await migratePersonal(db);
	const after = await ledger();
	await migratePersonal(db);
	assert.deepEqual(await ledger(), after);
	const journalLength = (folder: string) =>
		JSON.parse(readFileSync(join(folder, "meta/_journal.json"), "utf8")).entries
			.length;
	assert.equal(after.upstream.length, journalLength("drizzle"));
	assert.equal(after.personal.length, journalLength("personal-migrations"));
	assert.deepEqual([...after.upstream.slice(0, before.length)], [...before]);
	assert.deepEqual(
		[...after.personal.slice(0, priorPersonal.length)],
		[...priorPersonal],
	);
	const [sentinel] = await sql`select value from personal_upgrade_sentinel`;
	assert.equal(sentinel?.value, "preserved");
	const columns =
		await sql`select table_name,column_name from information_schema.columns where table_schema='public' and ((table_name='compose' and column_name in ('previewEnv','previewDomains')) or (table_name='preview_deployments' and column_name in ('composeId','isDeleting','imageTag')))`;
	assert.equal(columns.length, 5);
	const [owner] =
		await sql`select count(*)::int as count from pg_constraint where conrelid='preview_deployments'::regclass and conname='preview_deployment_service_check' and convalidated`;
	assert.equal(owner?.count, 1);
	console.log(
		`Upgrade ${seedVersion} passed. Upstream ${before.length} → ${after.upstream.length}, personal ${priorPersonal.length} → ${after.personal.length}. Repeated startup preserved both ledgers and data.`,
	);
} finally {
	await sql.end();
}
