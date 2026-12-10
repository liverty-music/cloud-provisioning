import * as gcp from '@pulumi/gcp'
import * as pulumi from '@pulumi/pulumi'

export interface WorkloadMonitoringArgs {
	projectId: pulumi.Input<string>
	notificationChannels: pulumi.Input<string>[]
	clusterName: string
}

/**
 * WorkloadMonitoring alerts on backend workloads that fail in ways no request
 * error shows (OpenSpec `backend/process/failure-alerts`).
 *
 * The metrics come from the kube-state-metrics Deployment in
 * `k8s/namespaces/backend/overlays/prod/kube-state-metrics`, which watches only
 * the `backend` namespace. GKE's managed kube state metrics report no
 * termination reason, so an OOM kill could not be told from any other restart.
 *
 * Restart loops are the cluster-wide Container Crash Loop policy in
 * `monitoring.ts`.
 */
export class WorkloadMonitoring extends pulumi.ComponentResource {
	constructor(
		name: string,
		args: WorkloadMonitoringArgs,
		opts?: pulumi.ComponentResourceOptions,
	) {
		super('gcp:liverty-music:WorkloadMonitoring', name, {}, opts)

		const { projectId, notificationChannels, clusterName } = args
		const cluster = `cluster="${clusterName}"`

		const policy = (
			resourceName: string,
			displayName: string,
			conditionName: string,
			query: string,
			duration: string,
			doc: string[],
		) =>
			new gcp.monitoring.AlertPolicy(
				resourceName,
				{
					project: projectId,
					displayName,
					combiner: 'OR',
					conditions: [
						{
							displayName: conditionName,
							conditionPrometheusQueryLanguage: {
								query,
								duration,
								evaluationInterval: '60s',
								// The policy must deploy before the first scrape
								// has registered the metric.
								disableMetricValidation: true,
							},
						},
					],
					alertStrategy: { autoClose: '3600s' },
					notificationChannels,
					documentation: {
						content: [`## ${displayName}`, '', ...doc].join('\n'),
						mimeType: 'text/markdown',
					},
				},
				{ parent: this },
			)

		// A restarted container keeps the reason in `last_terminated`; a Job Pod
		// that is not restarted keeps it in `terminated`.
		policy(
			'alert-backend-oom-killed',
			'Backend Container Killed for Memory',
			'A backend container was OOM-killed',
			[
				`(max by (pod, container) (kube_pod_container_status_last_terminated_reason{${cluster},reason="OOMKilled"}) > 0`,
				`and max by (pod, container) (increase(kube_pod_container_status_restarts_total{${cluster}}[5m])) > 0)`,
				`or max by (pod, container) (kube_pod_container_status_terminated_reason{${cluster},reason="OOMKilled"}) > 0`,
			].join(' '),
			'0s',
			[
				'The container in the `pod` and `container` labels was killed because it exceeded its memory limit. It may be running again.',
				'',
				'1. `kubectl -n backend describe pod <pod>` shows the limit and the last state.',
				"2. Look at the container's memory use before the kill (`kubernetes.io/container/memory/used_bytes`), then raise the limit in `k8s/namespaces/backend/` or fix the growth.",
			],
		)

		policy(
			'alert-backend-replicas-short',
			'Backend Workload Short of Instances',
			'Fewer ready replicas than desired for 10 minutes',
			`kube_deployment_status_replicas_available{${cluster}} < kube_deployment_spec_replicas{${cluster}}`,
			'600s',
			[
				'The Deployment in the `deployment` label has had fewer ready Pods than it asks for for 10 minutes.',
				'',
				'`kubectl -n backend get pods` and `kubectl -n backend describe pod <pod>`: look for Pending (no capacity or quota), image pull errors, or failing readiness probes.',
			],
		)

		// Without this, the two policies above would go quiet, not fire, when
		// kube-state-metrics stops.
		policy(
			'alert-backend-workload-metrics-absent',
			'Backend Workload Metrics Missing',
			'No Deployment metrics for 15 minutes',
			`absent(kube_deployment_spec_replicas{${cluster}})`,
			'900s',
			[
				'kube-state-metrics has reported nothing for 15 minutes, so OOM kills and missing replicas go unnoticed.',
				'',
				'`kubectl -n backend get pods -l app=kube-state-metrics` and its logs.',
			],
		)

		this.registerOutputs({})
	}
}
