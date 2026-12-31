import { db } from "@dokploy/server/db";
import {
	type apiCreatePreviewDeployment,
	applications,
	compose,
	deployments,
	organization,
	previewDeployments,
} from "@dokploy/server/db/schema";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, isNull } from "drizzle-orm";
import { quote } from "shell-quote";
import type { z } from "zod";
import { generatePassword } from "../templates";
import { removeDirectoryCode } from "../utils/filesystem/directory";
import { execAsync, execAsyncRemote } from "../utils/process/execAsync";
import { getRemoteDocker } from "../utils/servers/remote-docker";
import { removeTraefikConfig } from "../utils/traefik/application";
import { manageDomain, removeDomain } from "../utils/traefik/domain";
import { removeForwardAuthMiddleware } from "../utils/traefik/forward-auth";
import { findApplicationById } from "./application";
import { findComposeById } from "./compose";
import { removePreviewCompose } from "./compose-preview";
import { removeDeploymentsByPreviewDeploymentId } from "./deployment";
import { createDomain, findDomainById, updateDomainById } from "./domain";
import { commentPreviewStatus } from "./github";
import { getWebServerSettings } from "./web-server-settings";

export type PreviewDeployment = typeof previewDeployments.$inferSelect;

export const isPrimaryPreviewDomain = async (domainId: string) =>
	!!(await db.query.previewDeployments.findFirst({
		where: eq(previewDeployments.domainId, domainId),
		columns: { previewDeploymentId: true },
	}));

const lookupPreviewDeployment = (previewDeploymentId: string) =>
	db.query.previewDeployments.findFirst({
		where: eq(previewDeployments.previewDeploymentId, previewDeploymentId),
		with: {
			domain: true,
			domains: true,
			compose: { columns: { composeId: true, serverId: true } },
			application: {
				columns: {
					applicationId: true,
					serverId: true,
					buildServerId: true,
				},
			},
		},
	});

export const findPreviewDeploymentById = async (
	previewDeploymentId: string,
) => {
	const preview = await lookupPreviewDeployment(previewDeploymentId);
	if (!preview) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Preview Deployment not found",
		});
	}
	return preview;
};

type PreviewTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const withPreviewDeploymentLock = <T>(
	previewDeploymentId: string,
	run: (tx: PreviewTransaction) => Promise<T>,
) =>
	db.transaction(async (tx) => {
		const [preview] = await tx
			.select({ id: previewDeployments.previewDeploymentId })
			.from(previewDeployments)
			.where(eq(previewDeployments.previewDeploymentId, previewDeploymentId))
			.for("no key update");
		if (preview) {
			return run(tx);
		}
	});

const removePreviewVolumes = async (
	appName: string,
	serverId: string | null,
) => {
	// Swarm stops the containers after the service is gone, and a volume can't be removed while one still uses it.
	const command = `
		for i in $(seq 1 20); do
			volumes=$(docker volume ls -q --filter name=${quote([`^${appName}-`])});
			[ -z "$volumes" ] && exit 0;
			docker volume rm $volumes >/dev/null 2>&1 && exit 0;
			sleep 3;
		done;
		echo "Volumes still in use: $volumes" >&2;
		exit 1;
	`;
	await (serverId ? execAsyncRemote(serverId, command) : execAsync(command));
};

export const removePreviewDeployment = async (previewDeploymentId: string) => {
	try {
		const preview = await lookupPreviewDeployment(previewDeploymentId);
		if (!preview) return;
		if (preview.composeId) {
			await updatePreviewDeployment(previewDeploymentId, { isDeleting: true });
			await removePreviewCompose(preview);
			await removeDeploymentsByPreviewDeploymentId(
				preview,
				preview.compose?.serverId ?? null,
			);
			await db
				.delete(previewDeployments)
				.where(eq(previewDeployments.previewDeploymentId, previewDeploymentId));
			return preview;
		}

		if (!preview.applicationId) throw new Error("Preview application missing");
		const application = await findApplicationById(preview.applicationId);
		application.appName = preview.appName;
		const docker = await getRemoteDocker(application.serverId);

		const removed = await withPreviewDeploymentLock(
			previewDeploymentId,
			async (tx) => {
				try {
					await docker.getService(preview.appName).remove();
				} catch (error) {
					if (
						typeof error !== "object" ||
						error === null ||
						!("statusCode" in error) ||
						error.statusCode !== 404
					) {
						throw error;
					}
				}

				await tx
					.delete(previewDeployments)
					.where(
						eq(previewDeployments.previewDeploymentId, previewDeploymentId),
					);
				return true;
			},
		);
		if (!removed) return;

		const cleanupOperations = [
			() =>
				removeDeploymentsByPreviewDeploymentId(preview, application.serverId),
			() => removeDirectoryCode(application.appName, application.serverId),
			async () => {
				if (preview.domain) {
					await removeDomain(application, preview.domain.uniqueConfigKey);
				}
			},
			() => removeTraefikConfig(application.appName, application.serverId),
			async () => {
				if (application.buildServerId) {
					await removeDeploymentsByPreviewDeploymentId(
						preview,
						application.buildServerId,
					);
				}
			},
			async () => {
				if (application.buildServerId) {
					await removeDirectoryCode(
						application.appName,
						application.buildServerId,
					);
				}
			},
		];
		for (const operation of cleanupOperations) {
			try {
				await operation();
			} catch (error) {
				console.error(error);
			}
		}
		removePreviewVolumes(preview.appName, application.serverId).catch(
			console.error,
		);
		return preview;
	} catch (error) {
		const message =
			error instanceof Error
				? error.message
				: "Error deleting this preview deployment";
		throw new TRPCError({
			code: "BAD_REQUEST",
			message,
		});
	}
};
export const updatePreviewDeployment = async (
	previewDeploymentId: string,
	previewDeploymentData: Partial<PreviewDeployment>,
) => {
	const application = await db
		.update(previewDeployments)
		.set({
			...previewDeploymentData,
		})
		.where(eq(previewDeployments.previewDeploymentId, previewDeploymentId))
		.returning();

	return application;
};

export const findPreviewDeploymentsByApplicationId = async (
	applicationId: string,
) => {
	const deploymentsList = await db.query.previewDeployments.findMany({
		where: eq(previewDeployments.applicationId, applicationId),
		orderBy: desc(previewDeployments.createdAt),
		with: {
			deployments: {
				orderBy: desc(deployments.createdAt),
			},
			domain: true,
			domains: true,
		},
	});
	return deploymentsList;
};

const previewBeingCreated = () =>
	new TRPCError({
		code: "CONFLICT",
		message: "This preview is already being created",
	});

export const createPreviewDeployment = async (
	input: Pick<
		typeof previewDeployments.$inferInsert,
		| "applicationId"
		| "composeId"
		| "branch"
		| "imageTag"
		| "pullRequestId"
		| "pullRequestNumber"
		| "pullRequestTitle"
		| "pullRequestURL"
	> &
		(
			| { applicationId: string; composeId?: never }
			| { composeId: string; applicationId?: never }
		),
) => {
	const application = input.composeId
		? await findComposeById(input.composeId)
		: await findApplicationById(input.applicationId!);
	if (
		input.composeId &&
		(!("previewServiceName" in application) ||
			application.sourceType !== "github" ||
			application.composeType !== "docker-compose" ||
			!application.githubId ||
			!application.previewServiceName?.trim() ||
			!input.pullRequestId ||
			!input.pullRequestNumber)
	)
		throw new TRPCError({
			code: "BAD_REQUEST",
			message:
				"Compose previews require a GitHub pull request and a primary service",
		});
	// Swarm service names and DNS labels stop at 63 characters, and sslip.io domains append the server IP.
	const appName = `preview-${application.appName.slice(0, input.composeId ? 31 : 32)}-${generatePassword(6)}`;

	const org = await db.query.organization.findFirst({
		where: eq(organization.id, application.environment.project.organizationId),
	});
	const generateDomain = await generateWildcardDomain(
		application.previewWildcard || "*.sslip.io",
		appName,
		application.server?.ipAddress || "",
		org?.ownerId || "",
	);

	const previewDeployment = await db.transaction(async (tx) => {
		// Locking the application keeps simultaneous requests from all passing the limit check.
		if (input.composeId) {
			await tx
				.select({ id: compose.composeId })
				.from(compose)
				.where(eq(compose.composeId, input.composeId))
				.for("no key update");
		} else {
			await tx
				.select({ id: applications.applicationId })
				.from(applications)
				.where(eq(applications.applicationId, input.applicationId!))
				.for("no key update");
		}
		const limit = application.previewLimit ?? 3;
		const total = await tx.$count(
			previewDeployments,
			input.composeId
				? eq(previewDeployments.composeId, input.composeId)
				: eq(previewDeployments.applicationId, input.applicationId!),
		);
		if (total >= limit) {
			throw new TRPCError({
				code: "PRECONDITION_FAILED",
				message: `This application reached its limit of ${limit} previews`,
			});
		}
		const [created] = await tx
			.insert(previewDeployments)
			.values({ ...input, appName })
			.onConflictDoNothing()
			.returning();
		return created;
	});

	if (!previewDeployment) throw previewBeingCreated();

	try {
		const newDomain = await createDomain({
			host: generateDomain,
			path: application.previewPath,
			port: application.previewPort,
			https: application.previewHttps,
			certificateType: application.previewCertificateType,
			customCertResolver: application.previewCustomCertResolver,
			domainType: "preview",
			previewDeploymentId: previewDeployment.previewDeploymentId,
			forwardAuthEnabled:
				"previewForwardAuthEnabled" in application
					? application.previewForwardAuthEnabled
					: false,
			serviceName:
				"previewServiceName" in application
					? application.previewServiceName
					: undefined,
		});

		application.appName = appName;

		if ("applicationId" in application)
			await manageDomain(application, newDomain);

		await db
			.update(previewDeployments)
			.set({
				domainId: newDomain.domainId,
			})
			.where(
				eq(
					previewDeployments.previewDeploymentId,
					previewDeployment.previewDeploymentId,
				),
			);

		// The SSO toggle and allowlist skip previews without a linked domain, so catch a change made while this one was being created.
		const current = !input.composeId
			? await db.query.applications.findFirst({
					where: eq(applications.applicationId, input.applicationId!),
					columns: {
						previewForwardAuthEnabled: true,
						ssoAllowedEmails: true,
						ssoAllowedGroups: true,
						ssoAllowedEmailDomains: true,
					},
				})
			: null;
		if (current && "applicationId" in application) {
			const applicationRecord = application;
			const allowlistChanged = (
				[
					"ssoAllowedEmails",
					"ssoAllowedGroups",
					"ssoAllowedEmailDomains",
				] as const
			).some(
				(key) =>
					JSON.stringify(current[key]) !==
					JSON.stringify(applicationRecord[key]),
			);
			Object.assign(applicationRecord, current);
			if (current.previewForwardAuthEnabled !== newDomain.forwardAuthEnabled) {
				await applyPreviewForwardAuth(
					applicationRecord,
					newDomain.domainId,
					current.previewForwardAuthEnabled,
				);
			} else if (allowlistChanged && newDomain.forwardAuthEnabled) {
				await manageDomain(applicationRecord, newDomain);
			}
		}

		const preview = {
			...previewDeployment,
			domain: newDomain,
			domainId: newDomain.domainId,
		};
		await commentPreviewStatus(application, preview, "initializing");
		if (input.composeId)
			return (
				(await ensurePreviewTemplateDomains(preview.previewDeploymentId)) ??
				preview
			);
		return preview;
	} catch (error) {
		await removePreviewDeployment(previewDeployment.previewDeploymentId).catch(
			(cleanupError) =>
				console.error(
					"Failed to clean up partial preview deployment:",
					cleanupError,
				),
		);
		throw error;
	}
};

export const assertPreviewSource = (
	sourceType: typeof applications.$inferSelect.sourceType,
	{ branch, imageTag }: Partial<Pick<PreviewDeployment, "branch" | "imageTag">>,
) => {
	const isDocker = sourceType === "docker";
	if (sourceType === "drop") {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Previews need a Git repository or a Docker image",
		});
	}
	if (isDocker ? !imageTag || branch : !branch || imageTag) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: isDocker
				? "This application uses a Docker image, its previews need a tag instead of a branch"
				: "This application uses a Git repository, its previews need a branch instead of a tag",
		});
	}
};

export const upsertPreviewDeployment = async ({
	applicationId,
	branch,
	tag: imageTag,
}: z.infer<typeof apiCreatePreviewDeployment>) => {
	const application = await findApplicationById(applicationId);
	assertPreviewSource(application.sourceType, { branch, imageTag });

	// A pull request from a fork can use the same branch name, so those never match.
	const existing = await db.query.previewDeployments.findFirst({
		where: and(
			eq(previewDeployments.applicationId, applicationId),
			branch ? eq(previewDeployments.branch, branch) : undefined,
			imageTag ? eq(previewDeployments.imageTag, imageTag) : undefined,
			isNull(previewDeployments.pullRequestId),
		),
		with: { domain: true },
	});
	if (existing) {
		// The row exists before its domain does, so until then the first request is still creating it.
		if (!existing.domain) throw previewBeingCreated();
		return existing;
	}

	return createPreviewDeployment({ applicationId, branch, imageTag });
};

export const applyPreviewForwardAuth = async (
	previewApp: Awaited<ReturnType<typeof findApplicationById>>,
	domainId: string,
	enabled: boolean,
) => {
	await updateDomainById(domainId, { forwardAuthEnabled: enabled });
	const domain = await findDomainById(domainId);
	await manageDomain(previewApp, domain);
	if (!enabled) {
		await removeForwardAuthMiddleware(previewApp, domain.uniqueConfigKey);
	}
};

export const findPreviewDeploymentsByPullRequestIdForGithub = async (
	pullRequestId: string,
	githubId: string,
) => {
	const rows = await db.query.previewDeployments.findMany({
		where: eq(previewDeployments.pullRequestId, pullRequestId),
		with: {
			application: { columns: { githubId: true } },
			compose: { columns: { githubId: true } },
		},
	});
	return rows.filter(
		(row) =>
			row.application?.githubId === githubId ||
			row.compose?.githubId === githubId,
	);
};

export const findPreviewDeploymentByApplicationId = async (
	applicationId: string,
	pullRequestId: string,
) => {
	const previewDeploymentResult = await db.query.previewDeployments.findFirst({
		where: and(
			eq(previewDeployments.applicationId, applicationId),
			eq(previewDeployments.pullRequestId, pullRequestId),
		),
	});

	return previewDeploymentResult;
};

export const findPreviewDeploymentsByComposeId = async (composeId: string) =>
	db.query.previewDeployments.findMany({
		where: eq(previewDeployments.composeId, composeId),
		orderBy: desc(previewDeployments.createdAt),
		with: {
			deployments: { orderBy: desc(deployments.createdAt) },
			domain: true,
			domains: true,
		},
	});

export const findPreviewDeploymentByComposeId = async (
	composeId: string,
	pullRequestId: string,
) =>
	db.query.previewDeployments.findFirst({
		where: and(
			eq(previewDeployments.composeId, composeId),
			eq(previewDeployments.pullRequestId, pullRequestId),
		),
	});

const generateWildcardDomain = async (
	baseDomain: string,
	appName: string,
	serverIp: string,
	_userId?: string,
	servicePrefix?: string,
): Promise<string> => {
	if (!baseDomain.startsWith("*.")) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: 'The preview wildcard domain must start with "*."',
		});
	}
	let hash = `${appName}`;
	if (baseDomain.includes("sslip.io")) {
		let ip = "";

		if (process.env.NODE_ENV === "development") {
			ip = "127.0.0.1";
		}

		if (serverIp) {
			ip = serverIp;
		}

		if (!ip) {
			const settings = await getWebServerSettings();
			ip = settings?.serverIp || "";
		}

		const slugIp = ip.replaceAll(".", "-");
		const ipSuffix = slugIp === "" ? "" : `-${slugIp}`;
		if (servicePrefix) {
			// DNS labels are limited to 63 characters. sslip.io adds the encoded
			// server IP to the same label, so reserve room for that suffix.
			const labelLimit = 63 - ipSuffix.length;
			hash = getPreviewDomainLabel(servicePrefix, appName, labelLimit);
		}
		return baseDomain.replace("*", `${hash}${ipSuffix}`);
	}

	if (servicePrefix) hash = getPreviewDomainLabel(servicePrefix, appName);
	return baseDomain.replace("*", hash);
};

export const generatePreviewWildcardDomain = generateWildcardDomain;

export const getPreviewDomainLabel = (
	serviceName: string,
	appName: string,
	labelLimit = 63,
) => {
	// A full-length existing preview plus a 15-character IPv4 address can
	// leave no room for the service. Keep the unique end of the preview name.
	const suffix =
		appName.length + 2 > labelLimit
			? appName.slice(-(labelLimit - 9))
			: appName;
	const maxLength = labelLimit - suffix.length - 1;
	if (maxLength < 1)
		throw new Error("Preview app name is too long for an additional domain");
	const slug =
		serviceName
			.toLowerCase()
			.replace(/[^a-z0-9-]/g, "-")
			.replace(/-+/g, "-")
			.replace(/^-|-$/g, "")
			.slice(0, maxLength)
			.replace(/-+$/g, "") || "service".slice(0, maxLength);
	return `${slug}-${suffix}`;
};

export const ensurePreviewTemplateDomains = async (
	previewDeploymentId: string,
) => {
	const preview = await findPreviewDeploymentById(previewDeploymentId);
	if (!preview.composeId) return preview;
	if (preview.isDeleting)
		throw new TRPCError({
			code: "CONFLICT",
			message: "Preview deletion is in progress",
		});
	const compose = await findComposeById(preview.composeId);
	const previewDomains = [...(preview.domains ?? [])];
	const names = new Set(previewDomains.map((domain) => domain.serviceName));
	const hosts = new Set(
		previewDomains.map((domain) => domain.host.toLowerCase()),
	);
	for (const template of compose.previewDomains ?? []) {
		if (names.has(template.serviceName)) continue;
		const generated = await generatePreviewWildcardDomain(
			compose.previewWildcard || "*.sslip.io",
			preview.appName,
			compose.server?.ipAddress || "",
			undefined,
			template.serviceName,
		);
		// Different service names can normalize to the same DNS slug. Keep the
		// original host stable, including its sslip.io IP and random preview suffix.
		let host = generated;
		for (let index = 2; hosts.has(host.toLowerCase()); index++) {
			const prefix = `${index}-`;
			host = prefix + generated.slice(prefix.length);
		}
		hosts.add(host.toLowerCase());
		const domain = await createDomain({
			...template,
			host,
			domainType: "preview",
			previewDeploymentId,
		});
		previewDomains.push(domain);
		names.add(template.serviceName);
	}
	return { ...preview, domains: previewDomains };
};
