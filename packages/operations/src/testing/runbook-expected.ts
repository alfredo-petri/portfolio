// The expected operator runbook, extracted from aicontext/infraestrutura.md and compared statement by
// statement, in order. Images, commands, arguments, mounts and their access, networks, options, and
// the calls before and after each action are all part of the text below. Change the guide and this
// file together: the test refuses any difference.
export const EXPECTED_RUNBOOK_STEPS: ReadonlyArray<{ id: string; content: string }> = [
  {
    id: "define-script",
    content:
      'umask 077\ncat > ~/portfolio-restore.sh <<\'VARS\'\numask 077\nCTX=default\nJOB_USER=10005:10005\nWORK=/var/lib/portfolio/restoration/2026-12-25\nKEYS=/run/portfolio-restore\nOPS_IMAGE=\'<imagem operations por digest>\'\nAPI_IMAGE=\'<imagem api por digest>\'\nPG_IMAGE=\'postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5\'\nR2_NET=portfolio-net-egress-r2\nSTACK=portfolio\nUNIT=/etc/systemd/system/portfolio.service\nOLD=portfolio_postgres-data\nORIGIN_ROOT=/var/lib/portfolio/origins\nORIGIN_ID=origin-2026-12-25\nORIGIN=$ORIGIN_ROOT/$ORIGIN_ID\nNEW=portfolio-restored\nMEMORY=1g\nTMP_SIZE=256m\ndk() { docker --context "$CTX" "$@"; }\nservice() {\ndk ps -aq --filter "label=com.docker.compose.project=$STACK"  --filter "label=com.docker.compose.service=$1"\n}\ncompose() {\nset -- --profile jobs "$@"\n[ ! -f /etc/portfolio/signoz.env ] || set -- --env-file /etc/portfolio/signoz.env "$@"\ndk compose --project-name "$STACK" --project-directory /opt/portfolio  --env-file /etc/portfolio/portfolio.env  -f /opt/portfolio/infra/compose/compose.production.yml "$@"\n}\nunit_state() { systemctl show -p LoadState --value portfolio.service 2>/dev/null || echo not-found; }\nclose_stack() {\nlocal state\nstate=$(unit_state)\n[ "$state" != masked ] || return 0\n[ ! -f "$UNIT" ] || mv "$UNIT" "$UNIT.closed"\nif [ -f "$UNIT.closed" ] || [ "$state" != not-found ]; then\nsystemctl mask portfolio.service\nfi\n}\nwait_postgres() {\nlocal id attempt=0\nwhile [ "$attempt" -lt 60 ]; do\nid=$(service postgres | head -1)\n[ -z "$id" ] || dk exec "$id" pg_isready -q -h 127.0.0.1 -U postgres -d portfolio && return 0\nsleep 1\nattempt=$((attempt + 1))\ndone\necho "o PostgreSQL do stack não respondeu; a origem pode não estar de volta" >&2\nreturn 1\n}\nopen_stack() {\nlocal state\nstate=$(unit_state)\nif [ "$state" = masked ] || [ -f "$UNIT.closed" ] || [ -L "$UNIT" ]; then\nsystemctl unmask portfolio.service || true\n[ ! -f "$UNIT.closed" ] || mv "$UNIT.closed" "$UNIT"\nsystemctl daemon-reload\nsystemctl enable portfolio.service\nfi\n[ -f "$UNIT" ] || { echo "portfolio.service não está instalado" >&2; return 1; }\nsystemctl reload-or-restart portfolio.service || return 1\nwait_postgres\n}\norigin_mode() {\ndk run --rm --user 0:0 --network none --entrypoint sh -v "$OLD:/origin" "$PG_IMAGE"  -c \'[ -z "$1" ] || chmod "$1" /origin; stat -c %a /origin\' sh "${1:-}"\n}\nseal_origin() {\nlocal mode seal="$ORIGIN_ROOT/.seal-$OLD"\ndk volume inspect "$OLD" >/dev/null 2>&1 || return 0\nmode=$(origin_mode) || return 1\n[ "$mode" != 0 ] || return 0\n(umask 077 && printf \'%s\\n\' "$mode" > "$seal") || return 1\norigin_mode 0\n}\nunseal_origin() {\nlocal seal="$ORIGIN_ROOT/.seal-$OLD" mode\n[ -f "$seal" ] || return 0\nmode=$(cat "$seal") || return 1\norigin_mode "$mode" >/dev/null || return 1\nrm -f "$seal"\n}\norigin_closed() {\nlocal users\ncase "$(unit_state)" in\nmasked) ;;\nnot-found)\n[ ! -f "$UNIT.closed" ] || { echo "portfolio.service está fora do lugar sem máscara; repita close_stack" && return 1; } ;;\n*) echo "portfolio.service ainda pode subir a origem" && return 1 ;;\nesac\nusers=$(dk ps -aq --filter "volume=$OLD") || return 1\n[ -z "$users" ] || { echo "um contêiner ainda usa a origem" && return 1; }\ndk volume inspect "$OLD" >/dev/null 2>&1 || return 0\ndk run --rm --user postgres --network none --entrypoint sh  -v "$OLD:/var/lib/postgresql:ro" "$PG_IMAGE"  -c \'[ ! -r /var/lib/postgresql/18/docker/PG_VERSION ]\' ||\n{ echo "o PostgreSQL ainda consegue ler a origem" && return 1; }\n}\nkeys_in_ram() {\ncase "$(findmnt -n -o FSTYPE,OPTIONS -T "$KEYS")" in\nramfs* | tmpfs*noswap*) ;;\n*) echo "KEYS pode ir para o disco: monte ramfs ou tmpfs com noswap" && return 1 ;;\nesac\n}\njob() {\nlocal net=$1 image=$2 vars=$3 mounts=$4 name\nshift 4\nkeys_in_ram || return 1\nset -- "$image" "$@"\nfor name in $vars; do set -- --env-file "$KEYS/$name.env" "$@"; done\nfor name in $mounts; do\ncase $name in\nwork) set -- --mount "type=bind,src=$WORK,dst=/restore" "$@" ;;\nstate | recompose) set -- --mount "type=bind,src=$WORK/$name,dst=/restore/$name" "$@" ;;\nbackup | config | erasures | hold | rejected)\nset -- --mount "type=bind,src=$WORK/$name,dst=/restore/$name,readonly" "$@" ;;\nclear) set -- --mount "type=bind,src=$KEYS/clear,dst=/clear" "$@" ;;\n*) set -- --mount "type=bind,src=$KEYS/$name,dst=/keys/$name,readonly" "$@" ;;\nesac\ndone\ndk run --rm --init --read-only --tmpfs "/tmp:rw,noexec,nosuid,nodev,size=$TMP_SIZE"  --cap-drop ALL --security-opt no-new-privileges:true  --memory "$MEMORY" --memory-swap "$MEMORY" --user "$JOB_USER" --network "$net" "$@"\n}\nstage() {\norigin_closed || return 1\njob "$NEW" "$OPS_IMAGE" "restore target"  "state backup config erasures hold rejected identity.txt inventory.json authorization.json"  dist/cli/restore-backup.js "$@"\n}\nrecompose() {\njob "$NEW" "$OPS_IMAGE" "restore target"  "state recompose backup erasures hold identity.txt authorization.json"  dist/cli/restore-backup.js recompose "$@"\n}\nown() { [ "$JOB_USER" = 0:0 ] || chown "$JOB_USER" "$@"; }\nVARS',
  },
  {
    id: "mount-keys",
    content:
      '. ~/portfolio-restore.sh\ninstall -d -m 0700 "$WORK" "$KEYS"\nmountpoint -q "$KEYS" || mount -t ramfs -o mode=0700 portfolio-keys "$KEYS"\nkeys_in_ram\ninstall -d -m 0700 "$KEYS/clear" "$WORK"/{state,recompose,config,erasures,hold,rejected}\nown "$WORK" "$WORK"/{state,recompose,config,erasures,hold,rejected} "$KEYS" "$KEYS/clear"',
  },
  {
    id: "protect-keys",
    content: '. ~/portfolio-restore.sh\nchmod 0600 "$KEYS"/*.*\nown "$KEYS"/*.*',
  },
  {
    id: "close-stack",
    content:
      '. ~/portfolio-restore.sh\nclose_stack\nfor name in api-a api-b worker; do\nfor id in $(service "$name"); do dk stop "$id" && dk rm "$id"; done\ndone\ndate -u +%FT%TZ',
  },
  {
    id: "final-export",
    content: ". ~/portfolio-restore.sh\ncompose run --rm --no-deps erasure-export",
  },
  {
    id: "remove-origin-seal",
    content:
      '. ~/portfolio-restore.sh\nfor id in $(service postgres); do dk stop "$id" && dk rm "$id"; done\nseal_origin\norigin_closed && echo "origem protegida"',
  },
  {
    id: "list-backups",
    content:
      '. ~/portfolio-restore.sh\njob "$R2_NET" "$OPS_IMAGE" r2 "" dist/cli/fetch-backup.js --list',
  },
  {
    id: "fetch-backup",
    content:
      '. ~/portfolio-restore.sh\njob "$R2_NET" "$OPS_IMAGE" "r2 restore" "work inventory.json"  dist/cli/fetch-backup.js --set <daily/AAAA-MM-DD>',
  },
  {
    id: "read-config",
    content:
      '. ~/portfolio-restore.sh\njob none "$OPS_IMAGE" restore "state backup config identity.txt inventory.json clear"  dist/cli/restore-backup.js config',
  },
  {
    id: "origin-closed-check",
    content: '. ~/portfolio-restore.sh\norigin_closed && echo "origem protegida"',
  },
  {
    id: "create-new-db",
    content:
      '. ~/portfolio-restore.sh\ndk network create --internal "$NEW"\ndk volume create "$NEW"\ndk run -d --name "$NEW" --network "$NEW" --network-alias restored-db --env-file "$KEYS/pg.env"  --restart unless-stopped --security-opt no-new-privileges:true  -v "$NEW:/var/lib/postgresql" "$PG_IMAGE"\nuntil dk exec "$NEW" pg_isready -q -h 127.0.0.1 -U postgres -d portfolio; do sleep 1; done\njob "$NEW" "$API_IMAGE" provision "" node_modules/@portfolio/db/dist/cli/provision-roles.js',
  },
  {
    id: "fetch-backup-fresh",
    content:
      '. ~/portfolio-restore.sh\njob "$R2_NET" "$OPS_IMAGE" r2 "" dist/cli/fetch-backup.js --list\njob "$R2_NET" "$OPS_IMAGE" "r2 restore" "work inventory.json"  dist/cli/fetch-backup.js --set <daily/AAAA-MM-DD>',
  },
  {
    id: "load-dry-run",
    content:
      '. ~/portfolio-restore.sh\nchmod 0600 "$KEYS"/*.*\nown "$KEYS"/*.*\nstage load --dry-run',
  },
  {
    id: "load-confirm",
    content: ". ~/portfolio-restore.sh\nstage load --confirm <código>",
  },
  {
    id: "migrate-merge-dry",
    content:
      '. ~/portfolio-restore.sh\njob "$NEW" "$API_IMAGE" migration "" node_modules/@portfolio/db/dist/cli/migrate.js\nstage merge --dry-run',
  },
  {
    id: "merge-confirm",
    content: ". ~/portfolio-restore.sh\nstage merge --confirm <código>",
  },
  {
    id: "bootstrap-owner",
    content:
      '. ~/portfolio-restore.sh\nchmod 0600 "$KEYS"/*.*\nown "$KEYS"/*.*\njob "$NEW" "$API_IMAGE" "migration owner" owner.json  node_modules/@portfolio/db/dist/cli/bootstrap-owner.js',
  },
  {
    id: "verify",
    content: ". ~/portfolio-restore.sh\nstage verify",
  },
  {
    id: "open-stack-release",
    content: ". ~/portfolio-restore.sh\nopen_stack",
  },
  {
    id: "erase-clear-keys",
    content: '. ~/portfolio-restore.sh\numount "$KEYS" && rmdir "$KEYS"',
  },
  {
    id: "extend-script",
    content:
      'cat >> ~/portfolio-restore.sh <<\'VARS\'\nACTIVE=$NEW\nACTIVE_VOLUME=$NEW\norigin() {\nlocal verb=$1 access=ro\nshift\ndk volume inspect "$OLD" "$ACTIVE_VOLUME" >/dev/null || return 1\n[ "$verb" != discard ] || access=rw\nset -- "$OPS_IMAGE" dist/cli/isolated-origin.js "$verb" "$@" --origin-id "$ORIGIN_ID"\nif [ "$verb" != status ]; then\nset -- --pid host --cap-add SYS_PTRACE  -v "$OLD:/origin:$access" -v "$ACTIVE_VOLUME:/active:ro" "$@"\nfi\ndk run --rm --init --read-only --tmpfs /tmp:rw,noexec,nosuid,nodev,size=16m  --user 0:0 --cap-drop ALL --cap-add DAC_OVERRIDE --security-opt no-new-privileges:true  --network "container:$ACTIVE" --env-file "$ORIGIN/origin.env" -v "$ORIGIN:/state" "$@"\n}\nVARS\n. ~/portfolio-restore.sh\ninstall -d -m 0700 "$ORIGIN"',
  },
  {
    id: "register-dry",
    content: ". ~/portfolio-restore.sh\norigin register --dry-run",
  },
  {
    id: "register-confirm",
    content: ". ~/portfolio-restore.sh\norigin register --confirm <código>",
  },
  {
    id: "status",
    content: ". ~/portfolio-restore.sh\norigin status",
  },
  {
    id: "discard-dry",
    content: ". ~/portfolio-restore.sh\norigin discard --dry-run",
  },
  {
    id: "discard-confirm",
    content: ". ~/portfolio-restore.sh\norigin discard --confirm <código>",
  },
  {
    id: "verify-removal",
    content:
      '. ~/portfolio-restore.sh\ndk run --rm --user 0:0 --network none --entrypoint find -v "$OLD:/origin:ro" "$OPS_IMAGE"  /origin -mindepth 1\norigin status\ndk volume rm "$OLD"\ndk exec "$ACTIVE" pg_isready -h 127.0.0.1 -U postgres -d portfolio\ntail -n 1 "$ORIGIN/audit.jsonl"',
  },
  {
    id: "recompose-dry",
    content: ". ~/portfolio-restore.sh\nrecompose --dry-run",
  },
  {
    id: "recompose-confirm",
    content: ". ~/portfolio-restore.sh\nrecompose --confirm <código>",
  },
  {
    id: "signing-env",
    content:
      '. ~/portfolio-restore.sh\ngrep -E \'^PORTFOLIO_(AGE_RECIPIENT|SIGNING_PRIVATE_KEY|SIGNING_KEY_REF|R2_[A-Z_]+)=\'  /etc/portfolio/erasure-export.env > "$KEYS/signing.env"\necho PORTFOLIO_RECOMPOSITION_DIRECTORY=/restore/recompose >> "$KEYS/signing.env"\njob "$R2_NET" "$OPS_IMAGE" signing recompose dist/cli/erasure-recompose.js --dry-run',
  },
  {
    id: "recompose-sign",
    content:
      '. ~/portfolio-restore.sh\njob "$R2_NET" "$OPS_IMAGE" signing recompose dist/cli/erasure-recompose.js --confirm <código>\nrm "$KEYS/signing.env"',
  },
  {
    id: "set-aside-dry",
    content:
      '. ~/portfolio-restore.sh\njob "$R2_NET" "$OPS_IMAGE" "r2 restore" work  dist/cli/fetch-backup.js --set-aside <erasures/key ou hold/key> --dry-run',
  },
  {
    id: "set-aside-confirm",
    content:
      '. ~/portfolio-restore.sh\njob "$R2_NET" "$OPS_IMAGE" "r2 restore" work  dist/cli/fetch-backup.js --set-aside <erasures/key ou hold/key> --confirm <código>',
  },
  {
    id: "abandon-cleanup",
    content:
      '. ~/portfolio-restore.sh\numount "$KEYS" && rmdir "$KEYS"\ndk rm -f "$NEW" || true\ndk volume rm "$NEW"\ndk network rm "$NEW"\n[ -z "$(dk volume ls -q --filter "name=^$NEW\\$")" ] && [ ! -e "$KEYS" ] && echo "restauração abandonada"',
  },
  {
    id: "restore-origin",
    content: '. ~/portfolio-restore.sh\nunseal_origin && open_stack && echo "origem de volta"',
  },
  {
    id: "origin-users",
    content:
      ". ~/portfolio-restore.sh\ndk ps -a --filter \"volume=$OLD\" --format '{{.Names}} {{.Status}}'",
  },
  {
    id: "remove-pid",
    content:
      '. ~/portfolio-restore.sh\ndk run --rm --user 0:0 --network none --entrypoint rm -v "$OLD:/origin" "$OPS_IMAGE"  /origin/18/docker/postmaster.pid',
  },
  {
    id: "origin-identity",
    content:
      '. ~/portfolio-restore.sh\ndk run --rm --user 0:0 --network none --entrypoint stat -v "$OLD:/origin:ro" "$OPS_IMAGE"  -c \'%d %i\' /origin/18/docker',
  },
  {
    id: "recover-dry",
    content: ". ~/portfolio-restore.sh\norigin recover --dry-run",
  },
  {
    id: "recover-confirm",
    content: ". ~/portfolio-restore.sh\norigin recover --confirm <código>",
  },
]
