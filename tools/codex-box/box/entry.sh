#!/bin/bash
# codex-box's entrypoint. It only ever runs inside the container (the launcher,
# tools/codex-box/codex-box, starts every mode with `docker run`); see README.md.
#
#   login            Codex's device login; its auth.json goes out on stdout, framed
#   run [--model M]  `codex exec` on /box/work, the prompt on stdin
#   seed             copy /seed (the launcher's clone) into the job's volume
#   hold SECONDS     keep the job's volume mounted between the steps
#   handback SHA     the work as a patch against SHA, framed on stdout
#
# Codex runs here with its own sandbox off: its Linux sandbox needs bubblewrap,
# which needs user namespaces, which the container's seccomp profile refuses.
# The container is the boundary, so `login` and `run` first check that they are
# in it, and refuse otherwise.
set -euo pipefail
umask 077
export LC_ALL=C.UTF-8

LIB=/usr/local/lib/codex-box
CODEX_HOME=${CODEX_HOME:-/box/codex}
export CODEX_HOME

die() { printf 'codex-box: %s\n' "$*" >&2; exit 97; }

status_field() { awk -v k="$1:" '$1 == k { print $2 }' /proc/self/status; }

# Refuse unless this process is in the locked-down box: not root, no capability,
# no_new_privs, a seccomp filter, Docker's AppArmor profile, a read-only root,
# no network interface but loopback, and the egress socket mounted.
assert_box() {
	[ "$(id -u)" != 0 ] || die "refusing: running as root"
	[ "$(status_field CapEff)" = 0000000000000000 ] || die "refusing: has capabilities"
	[ "$(status_field CapBnd)" = 0000000000000000 ] || die "refusing: capability bounding set not empty"
	[ "$(status_field NoNewPrivs)" = 1 ] || die "refusing: no_new_privs not set"
	[ "$(status_field Seccomp)" = 2 ] || die "refusing: no seccomp filter"
	case "$(cat /proc/self/attr/current 2>/dev/null || true)" in
		"docker-default (enforce)") ;;
		*) die "refusing: not under Docker's AppArmor profile" ;;
	esac
	local ifs
	ifs=$(awk -F: 'NR > 2 { gsub(/ /, "", $1); if ($1 != "lo") print $1 }' /proc/net/dev)
	[ -z "$ifs" ] || die "refusing: has a network interface besides loopback"
	if (: > /.codex-box-write-test) 2>/dev/null; then
		die "refusing: the root filesystem is writable"
	fi
	[ -S /run/egress/egress.sock ] || die "refusing: no egress socket"
}

# The only way out: 127.0.0.1:3128 inside, the host's filter outside.
start_forwarder() {
	node "$LIB/forward.mjs" &
	local i
	for i in $(seq 1 50); do
		# listening on 127.0.0.1:3128 (0C38), without opening a tunnel to see it
		if awk '$2 == "0100007F:0C38" && $4 == "0A" { found = 1 } END { exit !found }' /proc/net/tcp; then
			return 0
		fi
		sleep 0.1
	done
	die "the forwarder did not start"
}

write_config() {
	mkdir -p "$CODEX_HOME"
	printf '%s\n' "${CODEX_BOX_CONFIG:-}" > "$CODEX_HOME/config.toml"
}

# emit NAME FILE: "NAME SIZE\n" then the file's bytes, on stdout.
emit() {
	printf '%s %s\n' "$1" "$(stat -c %s -- "$2")"
	cat -- "$2"
}

# take SRC DST CAP: copy a file the box wrote, only if it is a regular file
# (not a link, a pipe or a device), at most CAP bytes. Prints nothing.
take() {
	if [ -f "$1" ] && [ ! -L "$1" ]; then
		head -c "$3" -- "$1" > "$2" || true
		return 0
	fi
	return 1
}

mode_login() {
	assert_box
	mkdir -p "$CODEX_HOME"
	write_config
	start_forwarder
	# Codex's own output (the link and the code) goes to the terminal on stderr;
	# stdout carries only the framed auth.json, to the launcher.
	codex login --device-auth >&2
	[ -f "$CODEX_HOME/auth.json" ] || die "no auth.json after the login"
	emit auth "$CODEX_HOME/auth.json"
}

mode_run() {
	local model=""
	while [ $# -gt 0 ]; do
		case "$1" in
			--model)
				[[ ${2:-} =~ ^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$ ]] || die "bad model name"
				model=$2
				shift 2
				;;
			*) die "unknown argument" ;;
		esac
	done
	assert_box
	[ -d /box/work ] && [ -d "$CODEX_HOME" ] || die "the job's volume is not seeded"
	mkdir -p /box/out
	start_forwarder
	local args=(exec --json --color never
		--dangerously-bypass-approvals-and-sandbox
		--skip-git-repo-check -C /box/work
		-o /box/out/last-message.md)
	[ -z "$model" ] || args+=(-m "$model")
	# The prompt is this process's stdin.
	set +e
	codex "${args[@]}" -
	local rc=$?
	set -e
	exit "$rc"
}

mode_seed() {
	[ -d /seed/.git ] || die "nothing to seed"
	[ -d /box ] || die "no volume"
	mkdir -p /box/work /box/out "$CODEX_HOME"
	# The launcher's own clone: ordinary files, links kept as links.
	cp -R -P --preserve=mode,timestamps /seed/. /box/work/
	mkdir -p /box/work/node_modules
	write_config
	if [ "${1:-}" = --auth ]; then
		# auth.json on stdin, from the launcher's login store
		head -c 65536 > "$CODEX_HOME/auth.json"
	fi
}

mode_hold() {
	[[ ${1:-} =~ ^[0-9]{1,6}$ ]] || die "bad seconds"
	exec sleep "$1"
}

# The work as a patch, made in a fresh container (no process of the box's is
# alive here; /box is mounted read-only): a new git directory in /tmp, the
# launcher's clone (/base) for the base objects, the box's tree as the work tree.
# Nothing the box wrote is used as git configuration, hooks, attributes or
# object store: the box's .git is never read.
mode_handback() {
	local base=${1:-}
	[[ $base =~ ^[0-9a-f]{40}$ ]] || die "bad base commit"
	[ -d /base/.git/objects ] && [ -d /box/work ] || die "nothing to hand back"
	local t
	t=$(mktemp -d /tmp/handback.XXXXXXXX)
	unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY \
		GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CEILING_DIRECTORIES GIT_ATTR_SOURCE \
		GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT GIT_EXEC_PATH GIT_TEMPLATE_DIR
	export HOME=$t/home XDG_CONFIG_HOME=$t/home
	export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
	export GIT_OPTIONAL_LOCKS=0 GIT_PAGER=cat PAGER=cat GIT_ADVICE=0
	mkdir -p "$HOME"
	git init -q --bare --template= "$t/git"
	export GIT_DIR=$t/git GIT_WORK_TREE=/box/work GIT_INDEX_FILE=$t/index
	export GIT_ALTERNATE_OBJECT_DIRECTORIES=/base/.git/objects
	local c=(-c core.bare=false -c core.fsmonitor=false -c core.hooksPath=/dev/null
		-c core.untrackedCache=false -c core.splitIndex=false -c core.symlinks=true
		-c core.fileMode=true -c core.autocrlf=false -c core.safecrlf=false
		-c core.quotePath=true -c core.attributesFile=/dev/null
		-c core.excludesFile=/dev/null -c core.protectNTFS=true -c core.protectHFS=true
		-c diff.noprefix=false -c diff.mnemonicPrefix=false -c diff.relative=false
		-c diff.external= -c diff.ignoreSubmodules=none -c safe.directory=*)
	local empty
	empty=$(git "${c[@]}" mktree < /dev/null)
	cd /box/work
	git "${c[@]}" read-tree "$base"
	# Attributes come from an empty tree, not from the box's .gitattributes: no
	# filters, no text conversion, the bytes as they are.
	git "${c[@]}" --attr-source="$empty" add -A --ignore-errors 2> "$t/add.err" || true
	git "${c[@]}" --attr-source="$empty" diff --cached --binary --full-index \
		--no-renames --no-ext-diff --no-textconv --no-color --ignore-submodules=none \
		--src-prefix=a/ --dst-prefix=b/ "$base" -- > "$t/patch"
	git "${c[@]}" --attr-source="$empty" ls-files -z --others --ignored \
		--exclude-standard --directory > "$t/ignored" 2>/dev/null || true
	find /box/work -xdev \( -path /box/work/.git -o -path /box/work/node_modules \) -prune \
		-o ! -type f ! -type d ! -type l -printf '%y %P\0' > "$t/special" 2>/dev/null || true
	emit patch "$t/patch"
	head -c 65536 "$t/add.err" > "$t/errors"
	emit errors "$t/errors"
	head -c 262144 "$t/ignored" > "$t/ignored.cap"
	emit ignored "$t/ignored.cap"
	head -c 65536 "$t/special" > "$t/special.cap"
	emit special "$t/special.cap"
	if take /box/out/last-message.md "$t/last" 1048576; then
		emit last-message "$t/last"
	fi
	if take "$CODEX_HOME/auth.json" "$t/auth" 65536; then
		emit auth "$t/auth"
	fi
}

mode=${1:-}
[ $# -gt 0 ] && shift
case "$mode" in
	login) mode_login "$@" ;;
	run) mode_run "$@" ;;
	seed) mode_seed "$@" ;;
	hold) mode_hold "$@" ;;
	handback) mode_handback "$@" ;;
	*) die "usage: entry.sh login|run|seed|hold|handback" ;;
esac
