import {
	previewDomainsSchema,
	validatePreviewDomainPrimary,
} from "@dokploy/server/db/validations/preview-domain";
import { standardSchemaResolver as zodResolver } from "@hookform/resolvers/standard-schema";
import { Eye, EyeOff, Settings2, X } from "lucide-react";
import { type CSSProperties, useEffect, useState } from "react";
import { useFieldArray, useForm, useFormContext } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { CodeEditor } from "~/components/shared/code-editor";
import { VaultImportDialog } from "~/components/shared/vault-import-dialog";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "~/components/ui/dialog";
import {
	Form,
	FormControl,
	FormDescription,
	FormField,
	FormItem,
	FormLabel,
	FormMessage,
} from "~/components/ui/form";
import { Input, NumberInput } from "~/components/ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { api } from "~/utils/api";
import { PreviewServiceSelect } from "./preview-service-select";

const schema = z
	.object({
		env: z.string(),
		buildArgs: z.string(),
		buildSecrets: z.string(),
		wildcardDomain: z.string(),
		port: z.number().int().min(1).max(65535),
		previewLimit: z.number().int().min(1),
		previewServiceName: z.string().trim().optional(),
		previewDomains: previewDomainsSchema,
		previewLabels: z.array(z.string()).optional(),
		previewHttps: z.boolean(),
		previewPath: z.string(),
		previewCertificateType: z.enum(["letsencrypt", "none", "custom"]),
		previewCustomCertResolver: z.string().optional(),
		previewRequireCollaboratorPermissions: z.boolean(),
		previewIsolatedVolumes: z.boolean(),
	})
	.superRefine(validatePreviewDomainPrimary)
	.superRefine((input, ctx) => {
		if (
			input.previewCertificateType === "custom" &&
			!input.previewCustomCertResolver
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["previewCustomCertResolver"],
				message: "Required",
			});
		}
	});

type Schema = z.infer<typeof schema>;

export type PreviewTarget =
	| { applicationId: string; composeId?: never }
	| { composeId: string; applicationId?: never };

export const ShowPreviewSettings = ({
	applicationId,
	composeId,
}: PreviewTarget) => {
	const [isOpen, setIsOpen] = useState(false);
	const [isEnabled, setIsEnabled] = useState(false);
	const application = api.application.one.useQuery(
		{ applicationId: applicationId ?? "" },
		{ enabled: !!applicationId },
	);
	const compose = api.compose.one.useQuery(
		{ composeId: composeId ?? "" },
		{ enabled: !!composeId },
	);
	const { data, refetch } = composeId ? compose : application;
	const { mutateAsync: updateApplication, isPending: appPending } =
		api.application.update.useMutation();
	const { mutateAsync: updateCompose, isPending: composePending } =
		api.compose.update.useMutation();
	const isPending = appPending || composePending;
	const { data: haveValidLicense } =
		api.licenseKey.haveValidLicenseKey.useQuery();
	const { mutateAsync: setPreviewForwardAuth, isPending: isSettingSso } =
		api.forwardAuth.setPreviewEnabled.useMutation();

	const form = useForm<z.input<typeof schema>, unknown, Schema>({
		defaultValues: {
			env: "",
			buildArgs: "",
			buildSecrets: "",
			previewDomains: [],
			previewServiceName: "",
			wildcardDomain: "*.sslip.io",
			port: 3000,
			previewLimit: 3,
			previewLabels: [],
			previewHttps: false,
			previewPath: "/",
			previewCertificateType: "none",
			previewRequireCollaboratorPermissions: true,
			previewIsolatedVolumes: true,
		},
		resolver: zodResolver(schema),
	});

	const templates = useFieldArray({
		control: form.control,
		name: "previewDomains",
	});
	const { data: services } = api.compose.loadServices.useQuery(
		{ composeId: composeId || "", type: "cache" },
		{ enabled: isOpen && !!composeId, retry: false },
	);
	const previewHttps = form.watch("previewHttps");
	const wildcardDomain = form.watch("wildcardDomain");
	const isTraefikMeDomain = wildcardDomain?.includes("sslip.io") || false;
	const certificateType = form.watch("previewCertificateType");

	useEffect(() => {
		setIsEnabled(data?.isPreviewDeploymentsActive || false);
	}, [data?.isPreviewDeploymentsActive]);

	const { isDirty } = form.formState;
	useEffect(() => {
		if (data && !isDirty) {
			form.reset({
				env: data.previewEnv || "",
				buildArgs: application.data?.previewBuildArgs || "",
				buildSecrets: application.data?.previewBuildSecrets || "",
				wildcardDomain: data.previewWildcard || "*.sslip.io",
				port: data.previewPort || 3000,
				previewLabels: data.previewLabels || [],
				previewLimit: data.previewLimit || 3,
				previewHttps: data.previewHttps || false,
				previewPath: data.previewPath || "/",
				previewCertificateType: data.previewCertificateType || "none",
				previewCustomCertResolver: data.previewCustomCertResolver || "",
				previewRequireCollaboratorPermissions:
					data.previewRequireCollaboratorPermissions ?? true,
				previewIsolatedVolumes:
					application.data?.previewIsolatedVolumes ?? true,
				previewServiceName: compose.data?.previewServiceName ?? "",
				previewDomains: compose.data?.previewDomains ?? [],
			});
		}
	}, [data, isDirty]);

	const onSubmit = async (formData: Schema) => {
		if (composeId && !formData.previewServiceName) {
			form.setError("previewServiceName", {
				message: "Choose the primary Compose service",
			});
			return;
		}
		const shared = {
			previewEnv: formData.env,

			previewWildcard: formData.wildcardDomain,
			previewPort: formData.port,
			previewLabels: formData.previewLabels,
			previewLimit: formData.previewLimit,
			previewHttps: formData.previewHttps,
			previewPath: formData.previewPath,
			previewCertificateType: formData.previewCertificateType,
			previewCustomCertResolver: formData.previewCustomCertResolver,
			previewRequireCollaboratorPermissions:
				formData.previewRequireCollaboratorPermissions,
		};
		const save = composeId
			? updateCompose({
					...shared,
					composeId,
					previewServiceName: formData.previewServiceName,
					previewDomains: formData.previewDomains,
					isPreviewDeploymentsActive: isEnabled,
				})
			: updateApplication({
					...shared,
					applicationId: applicationId!,
					previewBuildArgs: formData.buildArgs,
					previewBuildSecrets: formData.buildSecrets,
					previewIsolatedVolumes: formData.previewIsolatedVolumes,
				});
		await save
			.then(() => {
				toast.success("Preview deployments settings updated");
				form.reset(formData);
				refetch();
				setIsOpen(false);
			})
			.catch((error) => {
				toast.error(error.message);
			});
	};
	return (
		<Dialog
			open={isOpen}
			onOpenChange={(open) => {
				if (open && composeId) {
					form.reset();
					setIsEnabled(data?.isPreviewDeploymentsActive ?? false);
				}
				setIsOpen(open);
			}}
		>
			<DialogTrigger asChild>
				<Button variant="outline" size="sm">
					<Settings2 className="size-3.5" />
					Configure
				</Button>
			</DialogTrigger>
			<DialogContent className="sm:max-w-2xl w-full">
				<DialogHeader>
					<DialogTitle>Preview deployments</DialogTitle>
				</DialogHeader>
				<Form {...form}>
					<form
						onSubmit={form.handleSubmit(onSubmit)}
						id="hook-form-preview-settings"
						className="grid w-full gap-6"
					>
						<div className="divide-y divide-border overflow-hidden rounded-lg border border-border">
							{data?.sourceType === "github" && (
								<>
									<ToggleRow
										title="Deploy pull requests"
										description="Create previews automatically when pull requests match these rules."
										checked={isEnabled}
										onCheckedChange={(checked) => {
											if (composeId) {
												setIsEnabled(checked);
												return;
											}
											updateApplication({
												isPreviewDeploymentsActive: checked,
												applicationId: applicationId!,
											})
												.then(() => {
													refetch();
													toast.success(
														checked
															? "Preview deployments enabled"
															: "Preview deployments disabled",
													);
												})
												.catch((error) => {
													toast.error(error.message);
												});
										}}
									/>
									<FormField
										control={form.control}
										name="previewRequireCollaboratorPermissions"
										render={({ field }) => (
											<ToggleRow
												title="Collaborators only"
												description="Only pull requests from users with admin, maintain or write access."
												checked={field.value}
												onCheckedChange={field.onChange}
											/>
										)}
									/>
								</>
							)}
							{!composeId && (
								<FormField
									control={form.control}
									name="previewIsolatedVolumes"
									render={({ field }) => (
										<ToggleRow
											title="Isolated volumes"
											description="Each preview gets its own empty volumes and skips bind mounts. When off, previews share the application's data."
											checked={field.value}
											onCheckedChange={field.onChange}
										/>
									)}
								/>
							)}{" "}
							{applicationId &&
								(haveValidLicense ||
									application.data?.previewForwardAuthEnabled) && (
									<ToggleRow
										title="Protect with SSO"
										description="Visitors log in through your identity provider."
										checked={
											application.data?.previewForwardAuthEnabled ?? false
										}
										disabled={isSettingSso}
										onCheckedChange={(checked) => {
											setPreviewForwardAuth({ applicationId, enabled: checked })
												.then(() => {
													refetch();
													toast.success(
														checked
															? "SSO enabled for preview deployments"
															: "SSO disabled for preview deployments",
													);
												})
												.catch((error) => {
													toast.error(error.message);
												});
										}}
									/>
								)}
						</div>

						{composeId && (
							<FormField
								control={form.control}
								name="previewServiceName"
								render={({ field }) => (
									<FormItem>
										<FormLabel>Compose Service</FormLabel>
										<PreviewServiceSelect
											services={services}
											value={field.value}
											onChange={field.onChange}
										/>
										<FormDescription>
											The service name in your Compose file to expose at the
											preview URL.
										</FormDescription>
										<FormMessage />
									</FormItem>
								)}
							/>
						)}
						{composeId && (
							<div className="flex flex-col gap-4">
								<h3>Additional service domains</h3>
								<p className="text-sm text-muted-foreground">
									New domains appear on the next deployment. Existing domains
									keep their settings.
								</p>
								{templates.fields.map((template, index) => (
									<div
										key={template.id}
										className="grid grid-cols-2 gap-4 rounded-lg border p-4"
									>
										<FormField
											control={form.control}
											name={`previewDomains.${index}.serviceName`}
											render={({ field }) => (
												<FormItem>
													<FormLabel>Service</FormLabel>
													<PreviewServiceSelect
														services={services}
														value={field.value}
														onChange={field.onChange}
													/>
													<FormMessage />
												</FormItem>
											)}
										/>
										<FormField
											control={form.control}
											name={`previewDomains.${index}.port`}
											render={({ field }) => (
												<FormItem>
													<FormLabel>Port</FormLabel>
													<FormControl>
														<NumberInput {...field} />
													</FormControl>
													<FormMessage />
												</FormItem>
											)}
										/>
										<FormField
											control={form.control}
											name={`previewDomains.${index}.path`}
											render={({ field }) => (
												<FormItem>
													<FormLabel>Path</FormLabel>
													<FormControl>
														<Input {...field} />
													</FormControl>
													<FormMessage />
												</FormItem>
											)}
										/>
										<FormField
											control={form.control}
											name={`previewDomains.${index}.https`}
											render={({ field }) => (
												<FormItem>
													<FormLabel>HTTPS</FormLabel>
													<FormControl>
														<Switch
															checked={field.value}
															onCheckedChange={field.onChange}
														/>
													</FormControl>
													<FormMessage />
												</FormItem>
											)}
										/>
										<FormField
											control={form.control}
											name={`previewDomains.${index}.certificateType`}
											render={({ field }) => (
												<FormItem>
													<FormLabel>Certificate provider</FormLabel>
													<Select
														value={field.value}
														onValueChange={field.onChange}
													>
														<FormControl>
															<SelectTrigger>
																<SelectValue />
															</SelectTrigger>
														</FormControl>
														<SelectContent>
															<SelectItem value="none">None</SelectItem>
															<SelectItem value="letsencrypt">
																Let's Encrypt
															</SelectItem>
															<SelectItem value="custom">Custom</SelectItem>
														</SelectContent>
													</Select>
													<FormMessage />
												</FormItem>
											)}
										/>
										{form.watch(`previewDomains.${index}.certificateType`) ===
											"custom" && (
											<FormField
												control={form.control}
												name={`previewDomains.${index}.customCertResolver`}
												render={({ field }) => (
													<FormItem>
														<FormLabel>Custom resolver</FormLabel>
														<FormControl>
															<Input {...field} value={field.value || ""} />
														</FormControl>
														<FormMessage />
													</FormItem>
												)}
											/>
										)}
										<Button
											type="button"
											variant="ghost"
											onClick={() => templates.remove(index)}
										>
											Remove domain
										</Button>
									</div>
								))}
								<Button
									type="button"
									variant="outline"
									onClick={() =>
										templates.append({
											serviceName: "",
											port: 3000,
											path: "/",
											https: false,
											certificateType: "none",
										})
									}
								>
									Add service domain
								</Button>
							</div>
						)}
						<div className="grid gap-4 sm:grid-cols-2">
							<FormField
								control={form.control}
								name="wildcardDomain"
								render={({ field }) => (
									<FormItem>
										<FormLabel>Wildcard domain</FormLabel>
										<FormControl>
											<Input placeholder="*.sslip.io" {...field} />
										</FormControl>
										<FormMessage />
									</FormItem>
								)}
							/>
							<FormField
								control={form.control}
								name="previewPath"
								render={({ field }) => (
									<FormItem>
										<FormLabel>Path</FormLabel>
										<FormControl>
											<Input placeholder="/" {...field} />
										</FormControl>
										<FormMessage />
									</FormItem>
								)}
							/>
							<FormField
								control={form.control}
								name="port"
								render={({ field }) => (
									<FormItem>
										<FormLabel>Container port</FormLabel>
										<FormControl>
											<NumberInput placeholder="3000" {...field} />
										</FormControl>
										<FormMessage />
									</FormItem>
								)}
							/>
							<FormField
								control={form.control}
								name="previewLimit"
								render={({ field }) => (
									<FormItem>
										<FormLabel>Max previews</FormLabel>
										<FormControl>
											<NumberInput placeholder="3" {...field} />
										</FormControl>
										<FormMessage />
									</FormItem>
								)}
							/>
							{data?.sourceType === "github" && (
								<FormField
									control={form.control}
									name="previewLabels"
									render={({ field }) => (
										<FormItem className="sm:col-span-2">
											<FormLabel>Trigger labels</FormLabel>
											<div className="flex min-h-9 flex-wrap items-center gap-1.5 rounded-md border border-input px-2 py-1.5 focus-within:ring-1 focus-within:ring-ring">
												{field.value?.map((label, index) => (
													<Badge
														key={`${label}-${index}`}
														variant="secondary"
														className="gap-1"
													>
														{label}
														<button
															type="button"
															aria-label={`Remove ${label}`}
															className="hover:text-destructive"
															onClick={() =>
																field.onChange(
																	field.value?.filter((_, i) => i !== index),
																)
															}
														>
															<X className="size-3" />
														</button>
													</Badge>
												))}
												<input
													className="min-w-32 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
													placeholder={
														field.value?.length
															? "Add label"
															: "Any pull request. Type a label and press Enter"
													}
													onKeyDown={(e) => {
														if (e.key !== "Enter") return;
														e.preventDefault();
														const label = e.currentTarget.value.trim();
														if (label && !field.value?.includes(label)) {
															field.onChange([...(field.value || []), label]);
														}
														e.currentTarget.value = "";
													}}
												/>
											</div>
											<FormMessage />
										</FormItem>
									)}
								/>
							)}
						</div>

						<div className="divide-y divide-border overflow-hidden rounded-lg border border-border">
							<FormField
								control={form.control}
								name="previewHttps"
								render={({ field }) => (
									<ToggleRow
										title="HTTPS"
										description={
											isTraefikMeDomain
												? "sslip.io doesn't support HTTPS. Use your own wildcard domain."
												: "Provision a certificate for each preview."
										}
										checked={field.value}
										onCheckedChange={field.onChange}
									/>
								)}
							/>
							{previewHttps && (
								<div className="grid gap-3 px-4 py-3 sm:grid-cols-2">
									<FormField
										control={form.control}
										name="previewCertificateType"
										render={({ field }) => (
											<FormItem>
												<FormLabel>Certificate</FormLabel>
												<Select
													onValueChange={field.onChange}
													value={field.value}
												>
													<FormControl>
														<SelectTrigger>
															<SelectValue placeholder="Select a provider" />
														</SelectTrigger>
													</FormControl>
													<SelectContent>
														<SelectItem value="none">None</SelectItem>
														<SelectItem value="letsencrypt">
															Let's Encrypt
														</SelectItem>
														<SelectItem value="custom">
															Custom resolver
														</SelectItem>
													</SelectContent>
												</Select>
												<FormMessage />
											</FormItem>
										)}
									/>
									{certificateType === "custom" && (
										<FormField
											control={form.control}
											name="previewCustomCertResolver"
											render={({ field }) => (
												<FormItem>
													<FormLabel>Resolver</FormLabel>
													<FormControl>
														<Input
															placeholder="my-custom-resolver"
															{...field}
														/>
													</FormControl>
													<FormMessage />
												</FormItem>
											)}
										/>
									)}
								</div>
							)}
						</div>

						<EnvEditor
							name="env"
							label="Environment"
							placeholder={"NODE_ENV=production\nPORT=3000"}
						/>
						{data?.sourceType !== "docker" &&
							application.data?.buildType === "dockerfile" && (
								<>
									<EnvEditor
										name="buildArgs"
										label="Build arguments"
										placeholder="NPM_TOKEN=xyz"
									/>
									<EnvEditor
										name="buildSecrets"
										label="Build secrets"
										placeholder="NPM_TOKEN=xyz"
									/>
								</>
							)}
					</form>
				</Form>
				<DialogFooter>
					<Button variant="secondary" onClick={() => setIsOpen(false)}>
						Cancel
					</Button>
					<Button
						isLoading={isPending}
						form="hook-form-preview-settings"
						type="submit"
					>
						Save
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
};

const ToggleRow = ({
	title,
	description,
	checked,
	disabled,
	onCheckedChange,
}: {
	title: string;
	description: string;
	checked: boolean;
	disabled?: boolean;
	onCheckedChange: (checked: boolean) => void;
}) => (
	<div className="flex items-center justify-between gap-4 px-4 py-3">
		<div className="min-w-0">
			<p className="text-sm font-medium">{title}</p>
			<p className="text-xs text-muted-foreground">{description}</p>
		</div>
		<Switch
			checked={checked}
			disabled={disabled}
			onCheckedChange={onCheckedChange}
		/>
	</div>
);

const EnvEditor = ({
	name,
	label,
	placeholder,
}: {
	name: "env" | "buildArgs" | "buildSecrets";
	label: string;
	placeholder: string;
}) => {
	const [hidden, setHidden] = useState(true);
	const form = useFormContext<Schema>();
	return (
		<FormField
			control={form.control}
			name={name}
			render={({ field }) => (
				<FormItem>
					<div className="flex items-center justify-between">
						<FormLabel>{label}</FormLabel>
						<div className="flex items-center gap-1">
							<VaultImportDialog
								currentEnv={field.value ?? ""}
								onImport={(next) =>
									form.setValue(name, next, { shouldDirty: true })
								}
							/>
							<Button
								type="button"
								variant="ghost"
								size="icon-xs"
								className="text-muted-foreground"
								aria-label={hidden ? "Show values" : "Hide values"}
								onClick={() => setHidden(!hidden)}
							>
								{hidden ? (
									<Eye className="size-3.5" />
								) : (
									<EyeOff className="size-3.5" />
								)}
							</Button>
						</div>
					</div>
					<FormControl>
						<CodeEditor
							style={
								{
									WebkitTextSecurity: hidden ? "disc" : null,
								} as CSSProperties
							}
							language="properties"
							disabled={hidden}
							lineWrapping
							placeholder={placeholder}
							className="h-40 font-mono"
							{...field}
						/>
					</FormControl>
					<FormMessage />
				</FormItem>
			)}
		/>
	);
};
