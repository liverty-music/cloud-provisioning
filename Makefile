# Bun type checks, lints, formats and tests (bunfig.toml). Other tools run
# from node_modules/.bin (no `npx`: it costs about 0.5 s a call).
export PATH := $(CURDIR)/node_modules/.bin:$(PATH)

.PHONY: lint lint-ts lint-k8s fix test check

## lint: all linters — TypeScript (bun lint + bun fmt + bun check) and K8s manifests (kustomize + kube-linter + spot check)
lint: lint-ts lint-k8s

## lint-ts: lint, format check and typecheck for Pulumi code, the lint scripts and the unit specs
lint-ts:
	bun lint src scripts
	bun fmt --check src scripts
	bun check
	bun check -p scripts
	bun check -p tsconfig.test.json

## lint-k8s: patched Login V2 image check + image digest check + render + kube-linter + spot nodeSelector check + collector config check (needs Docker) + CRD version/schema validation for K8s manifests
## Renders all four overlay groups (11 namespaces × 2 envs + 1 cluster × 2 envs = 24 overlays).
## NOTE: explicit listing of the four globs rather than `{dev,prod}` brace expansion.
## Make's default SHELL=/bin/sh is `dash` on Debian-family runners; dash does not
## expand `{dev,prod}`, the literal token would iterate once over a non-existent
## path and the loop would silently lint nothing.
## The output filename includes both namespace and env (`<ns>-<env>.yaml`) so that
## dev and prod rendered files don't collide.
# Schema validation (kubeconform) inputs.
# KUBERNETES_VERSION: the minor both GKE clusters run; bump with the clusters.
# CRDS_CATALOG_REF: datreeio/CRDs-catalog pinned to a commit, used only for
# kinds whose CRDs are not rendered here (Gateway API, NACK, GKE-managed).
# Rendered CRDs are checked against their own served versions first by
# scripts/check-crd-versions.ts, which is what catches an unserved apiVersion.
# The check scripts are TypeScript run directly by Node (needs `bun install`).
KUBERNETES_VERSION ?= 1.35.0
CRDS_CATALOG_REF ?= ad3b08c5045129d7bb1eeffd8e61719b2c8dd1e2
# Downloaded schemas are cached so a flaky network (the pre-commit gate runs
# this locally) does not fail lint-k8s on a fetch. The Kubernetes schemas are
# published per released version and the catalog is pinned to a commit, so a
# cached copy does not go stale; changing either variable changes the URL.
KUBECONFORM_CACHE ?= $(HOME)/.cache/kubeconform
# k8s/schemas holds the schemas of GKE-managed CRDs the catalog does not have,
# copied from the cluster:
#   kubectl get crd <plural>.<group> -o json | jq '.spec.versions[] | select(.name=="<version>").schema.openAPIV3Schema'

lint-k8s:
	node scripts/check-zitadel-login-image.ts
	node scripts/check-image-pins.ts
	mkdir -p /tmp/rendered
	@for overlay in k8s/namespaces/*/overlays/dev k8s/namespaces/*/overlays/prod k8s/cluster/overlays/dev k8s/cluster/overlays/prod; do \
		namespace=$$(echo "$$overlay" | cut -d'/' -f3); \
		env=$$(basename "$$overlay"); \
		echo "==> Rendering $$namespace ($$env)"; \
		node scripts/kustomize-build.ts "$$overlay" "/tmp/rendered/$${namespace}-$${env}.yaml" || exit 1; \
	done
	kube-linter lint /tmp/rendered --config .kube-linter.yaml
	node scripts/check-spot-nodeselector.ts /tmp/rendered
	node scripts/check-otel-collector-config.ts /tmp/rendered
	rm -rf /tmp/crd-schemas
	node scripts/check-crd-versions.ts /tmp/rendered /tmp/crd-schemas
	mkdir -p $(KUBECONFORM_CACHE)
	kubeconform -summary -strict -cache $(KUBECONFORM_CACHE) \
		-kubernetes-version $(KUBERNETES_VERSION) \
		-skip CustomResourceDefinition \
		-schema-location default \
		-schema-location '/tmp/crd-schemas/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json' \
		-schema-location 'k8s/schemas/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json' \
		-schema-location 'https://raw.githubusercontent.com/datreeio/CRDs-catalog/$(CRDS_CATALOG_REF)/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json' \
		/tmp/rendered

## fix: auto-fix lint findings and formatting
fix:
	bun lint --fix src scripts
	bun fmt src scripts

## test: unit tests (bun test)
test:
	bun test

## check: full pre-commit check (lint-ts + test; lint-k8s requires kustomize/kube-linter)
check: lint-ts test
