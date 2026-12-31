import {
	ArrowUpRight,
	Box,
	ClipboardList,
	FileText,
	GitBranch,
	GitPullRequest,
	Hammer,
	Pencil,
	Plus,
	Rocket,
	Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { DialogAction } from "~/components/shared/dialog-action";
import {
	EmptyState,
	ListLoader,
	Row,
	RowList,
	StatusPill,
} from "~/components/shared/list-states";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "~/components/ui/dialog";
import { api } from "~/utils/api";
import { ShowComposeContainers } from "../../compose/containers/show-compose-containers";
import { ShowModalLogs } from "../../settings/web-server/show-modal-logs";
import { ShowDeploymentsModal } from "../deployments/show-deployments-modal";
import { AddPreviewDomain } from "./add-preview-domain";
import { CreatePreview } from "./create-preview";
import {
	type PreviewTarget,
	ShowPreviewSettings,
} from "./show-preview-settings";

export const ShowPreviewDeployments = (target: PreviewTarget) => {
	const { applicationId, composeId } = target;
	const { data: application } = api.application.one.useQuery(
		{ applicationId: applicationId ?? "" },
		{ enabled: !!applicationId },
	);
	const { data: compose } = api.compose.one.useQuery(
		{ composeId: composeId ?? "" },
		{ enabled: !!composeId },
	);
	const data = composeId ? compose : application;
	const { mutateAsync: deleteDomain } = api.domain.delete.useMutation();
	const { data: permissions } = api.user.getPermissions.useQuery();
	const canEditService = !!permissions?.service.create;

	const { mutateAsync: deletePreviewDeployment, isPending } =
		api.previewDeployment.delete.useMutation();

	const { mutateAsync: deployPreviewDeployment } =
		api.previewDeployment.deploy.useMutation();

	const { mutateAsync: redeployPreviewDeployment } =
		api.previewDeployment.redeploy.useMutation();

	const {
		data: previewDeployments,
		refetch: refetchPreviewDeployments,
		isLoading: isLoadingPreviewDeployments,
	} = api.previewDeployment.all.useQuery(target, {
		enabled: !!applicationId || !!composeId,
		refetchInterval: 2000,
	});

	const isDocker = data?.sourceType === "docker";
	const canPreview = data?.sourceType !== "drop";

	const handleDeletePreviewDeployment = async (previewDeploymentId: string) => {
		deletePreviewDeployment({
			previewDeploymentId: previewDeploymentId,
		})
			.then(() => {
				refetchPreviewDeployments();
				toast.success("Preview deployment deleted");
			})
			.catch((error) => {
				toast.error(error.message);
			});
	};

	return (
		<Card>
			<CardHeader className="flex flex-row flex-wrap items-center justify-between gap-4">
				<CardTitle>Preview deployments</CardTitle>
				{canPreview && (
					<div className="flex items-center gap-2">
						{canEditService && <ShowPreviewSettings {...target} />}
						{applicationId && permissions?.deployment.create && (
							<CreatePreview
								key={data?.sourceType}
								applicationId={applicationId}
								isDocker={isDocker}
							/>
						)}
					</div>
				)}
			</CardHeader>
			<CardContent>
				{!canPreview && !previewDeployments?.length ? (
					<p className="text-sm text-muted-foreground">
						Connect this application to a Git repository or a Docker image to
						deploy previews.
					</p>
				) : isLoadingPreviewDeployments ? (
					<ListLoader rows={2} />
				) : !previewDeployments?.length ? (
					<EmptyState
						icon={GitPullRequest}
						title="No preview deployments"
						description={
							composeId
								? compose?.isPreviewDeploymentsActive
									? "Open a pull request to deploy a preview."
									: "Automatic pull request previews are off."
								: isDocker
									? "Deploy any tag of the image to its own URL."
									: data?.isPreviewDeploymentsActive &&
											data.sourceType === "github"
										? "Open a pull request or pick a branch to deploy a preview of it."
										: "Deploy any branch to its own URL."
						}
					/>
				) : (
					<RowList>
						{previewDeployments.map((deployment) => {
							const domain = deployment.domain;
							const url = domain
								? `${domain.https ? "https" : "http"}://${domain.host}${domain.path || "/"}`
								: null;
							const label = deployment.pullRequestNumber
								? `#${deployment.pullRequestNumber}`
								: (deployment.imageTag ?? deployment.branch);
							const status = deployment.isDeleting
								? { tone: "warning" as const, label: "Deleting" }
								: (STATUS[deployment.previewStatus] ?? IDLE);
							return (
								<Row
									key={deployment.previewDeploymentId}
									title={
										!deployment.pullRequestURL ? (
											<span className="truncate">{label}</span>
										) : (
											<a
												href={deployment.pullRequestURL}
												target="_blank"
												rel="noopener"
												className="flex min-w-0 items-center gap-1.5 hover:underline"
											>
												<span className="shrink-0 font-normal text-muted-foreground">
													#{deployment.pullRequestNumber}
												</span>
												<span className="truncate">
													{deployment.pullRequestTitle}
												</span>
											</a>
										)
									}
									meta={
										composeId && "domains" in deployment ? (
											<div className="grid gap-0.5">
												{[...deployment.domains]
													.sort(
														(a, b) =>
															Number(b.domainId === deployment.domainId) -
															Number(a.domainId === deployment.domainId),
													)
													.map((d) => (
														<div
															key={d.domainId}
															className="flex items-center gap-1"
														>
															<span>{d.serviceName}</span>
															<a
																className="truncate hover:underline"
																href={`${d.https ? "https" : "http"}://${d.host}${d.path || "/"}`}
																target="_blank"
																rel="noreferrer"
															>
																{d.host}
																{d.path === "/" ? "" : d.path}
															</a>
															{!d.enabled && <span>Disabled</span>}
															{permissions?.domain.create &&
																permissions.domain.read && (
																	<AddPreviewDomain
																		previewDeploymentId={
																			deployment.previewDeploymentId
																		}
																		domainId={d.domainId}
																	>
																		<Button
																			variant="ghost"
																			size="icon-xs"
																			aria-label={`Edit ${d.host}`}
																		>
																			<Pencil className="size-3" />
																		</Button>
																	</AddPreviewDomain>
																)}
															{permissions?.domain.delete &&
																d.domainId !== deployment.domainId && (
																	<DialogAction
																		type="destructive"
																		title="Delete domain"
																		description={
																			compose?.previewDomains.some(
																				(t) => t.serviceName === d.serviceName,
																			)
																				? "The preview template will recreate this domain on the next deployment. Remove the template to keep it deleted."
																				: "Rebuild this preview to apply the change."
																		}
																		onClick={async () => {
																			try {
																				await deleteDomain({
																					domainId: d.domainId,
																				});
																				await refetchPreviewDeployments();
																				toast.success(
																					"Domain deleted. Rebuild the preview to apply routing changes.",
																				);
																			} catch (error) {
																				toast.error(
																					error instanceof Error
																						? error.message
																						: "Could not delete domain",
																				);
																			}
																		}}
																	>
																		<Button
																			variant="ghost"
																			size="icon-xs"
																			aria-label={`Delete ${d.host}`}
																		>
																			<Trash2 className="size-3" />
																		</Button>
																	</DialogAction>
																)}
														</div>
													))}
											</div>
										) : (
											<span className="flex min-w-0 items-center gap-1.5">
												{deployment.pullRequestURL && (
													<>
														<GitBranch className="size-3 shrink-0" />
														<span className="shrink-0">
															{deployment.branch}
														</span>
													</>
												)}
												{!composeId && url && (
													<>
														{deployment.pullRequestURL && <span>·</span>}
														<a
															href={url}
															target="_blank"
															rel="noopener"
															className="inline-flex min-w-0 items-center gap-0.5 text-foreground/80 hover:underline"
														>
															<span className="truncate">{domain?.host}</span>
															<ArrowUpRight className="size-3 shrink-0" />
														</a>
													</>
												)}
											</span>
										)
									}
									status={
										<StatusPill tone={status.tone}>{status.label}</StatusPill>
									}
									actions={
										<>
											{composeId &&
												permissions?.service.read &&
												!deployment.isDeleting && (
													<Dialog>
														<DialogTrigger asChild>
															<Button
																variant="ghost"
																size="icon-sm"
																aria-label="Preview containers"
															>
																<Box className="size-3.5" />
															</Button>
														</DialogTrigger>
														<DialogContent className="sm:max-w-5xl">
															<DialogHeader>
																<DialogTitle>
																	Containers for {label}
																</DialogTitle>
															</DialogHeader>
															<ShowComposeContainers
																appName={deployment.appName}
																appType="docker-compose"
																serverId={data?.serverId || undefined}
																serviceId={composeId}
															/>
														</DialogContent>
													</Dialog>
												)}
											{!composeId && permissions?.docker.read && (
												<ShowModalLogs
													appName={deployment.appName}
													serverId={data?.serverId || ""}
												>
													<Button
														variant="ghost"
														size="icon-sm"
														className="text-muted-foreground"
														aria-label="Logs"
													>
														<FileText className="size-3.5" />
													</Button>
												</ShowModalLogs>
											)}
											<ShowDeploymentsModal
												id={deployment.previewDeploymentId}
												type="previewDeployment"
												serverId={data?.serverId || ""}
											>
												<Button
													variant="ghost"
													size="icon-sm"
													className="text-muted-foreground"
													aria-label="Deployments"
												>
													<ClipboardList className="size-3.5" />
												</Button>
											</ShowDeploymentsModal>
											{permissions?.deployment.create && (
												<DialogAction
													title="Deploy preview"
													description={`Pulls the latest ${deployment.imageTag ? "image" : "code"} of ${label} and deploys it.`}
													type="default"
													onClick={async () => {
														await deployPreviewDeployment({
															previewDeploymentId:
																deployment.previewDeploymentId,
														})
															.then(() => {
																toast.success("Deployment started");
																refetchPreviewDeployments();
															})
															.catch((error) => {
																toast.error(error.message);
															});
													}}
												>
													<Button
														variant="ghost"
														size="icon-sm"
														className="text-muted-foreground"
														aria-label="Deploy"
														disabled={
															deployment.isDeleting ||
															deployment.previewStatus === "running"
														}
													>
														<Rocket className="size-3.5" />
													</Button>
												</DialogAction>
											)}
											{permissions?.deployment.create &&
												!deployment.imageTag && (
													<DialogAction
														title="Rebuild preview"
														description="Rebuilds this preview without pulling new code."
														type="default"
														onClick={async () => {
															await redeployPreviewDeployment({
																previewDeploymentId:
																	deployment.previewDeploymentId,
															})
																.then(() => {
																	toast.success("Rebuild started");
																	refetchPreviewDeployments();
																})
																.catch(() => {
																	toast.error(
																		"Error rebuilding preview deployment",
																	);
																});
														}}
													>
														<Button
															variant="ghost"
															size="icon-sm"
															className="text-muted-foreground"
															aria-label="Rebuild"
															disabled={
																deployment.isDeleting ||
																deployment.previewStatus === "running"
															}
														>
															<Hammer className="size-3.5" />
														</Button>
													</DialogAction>
												)}
											{permissions?.domain.create && (
												<AddPreviewDomain
													previewDeploymentId={deployment.previewDeploymentId}
													domainId={composeId ? undefined : domain?.domainId}
												>
													<Button
														variant="ghost"
														size="icon-sm"
														className="text-muted-foreground"
														aria-label={
															composeId ? "Add domain" : "Edit domain"
														}
													>
														{composeId ? (
															<Plus className="size-3.5" />
														) : (
															<Pencil className="size-3.5" />
														)}
													</Button>
												</AddPreviewDomain>
											)}
											{permissions?.deployment.cancel && (
												<DialogAction
													type="destructive"
													title="Delete preview"
													description={`The preview for ${label}, its containers and its isolated volumes will be removed.`}
													onClick={() =>
														handleDeletePreviewDeployment(
															deployment.previewDeploymentId,
														)
													}
												>
													<Button
														variant="ghost"
														size="icon-sm"
														className="text-muted-foreground hover:text-destructive"
														aria-label="Delete"
														isLoading={isPending}
													>
														<Trash2 className="size-3.5" />
													</Button>
												</DialogAction>
											)}
										</>
									}
								/>
							);
						})}
					</RowList>
				)}
			</CardContent>
		</Card>
	);
};

const STATUS: Record<
	string,
	{ label: string; tone: "success" | "warning" | "error" | "muted" }
> = {
	done: { label: "Ready", tone: "success" },
	running: { label: "Building", tone: "warning" },
	error: { label: "Failed", tone: "error" },
};

const IDLE = { label: "Idle", tone: "muted" } as const;
