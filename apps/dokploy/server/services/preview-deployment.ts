import { findPreviewDeploymentById, IS_CLOUD } from "@dokploy/server";
import { TRPCError } from "@trpc/server";
import type { DeploymentJob } from "@/server/queues/queue-types";
import { myQueue } from "@/server/queues/queueSetup";
import { deploy } from "@/server/utils/deploy";

export const cancelWaitingPreviewJobs = (id: string) =>
	myQueue.removeWaiting(
		(data) => "previewDeploymentId" in data && data.previewDeploymentId === id,
	);
export const queuePreviewDeployment = async (
	previewDeploymentId: string,
	job: Pick<DeploymentJob, "type" | "titleLog"> & { descriptionLog?: string },
) => {
	const {
		applicationId,
		composeId,
		application,
		compose,
		branch,
		imageTag,
		isDeleting,
	} = await findPreviewDeploymentById(previewDeploymentId);
	if (isDeleting)
		throw new TRPCError({
			code: "CONFLICT",
			message: "Preview deletion is in progress",
		});
	const serverId = compose?.serverId ?? application?.serverId;
	const jobData: DeploymentJob = {
		descriptionLog: imageTag ? `Tag: ${imageTag}` : `Branch: ${branch}`,
		...job,
		...(composeId
			? { composeId, applicationType: "compose-preview" as const }
			: {
					applicationId: applicationId!,
					applicationType: "application-preview" as const,
				}),
		previewDeploymentId,
		server: !!serverId,
		serverId: serverId ?? undefined,
	};

	if (IS_CLOUD && serverId) {
		deploy(jobData).catch((error) => {
			console.error("Background deployment failed:", error);
		});
		return;
	}
	await myQueue.add("deployments", jobData, {
		removeOnComplete: true,
		removeOnFail: true,
	});
};
