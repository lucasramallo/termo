# What `install-local.sh` and `uninstall-local.sh` share. Sourced, not run.

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

home_dir="${PREFIX-${HOME:?HOME não definido}}"
case "$home_dir" in
  # Probably a variable without a value: it must not mean the real home.
  "") fail "PREFIX está vazio." ;;
  *$'\n'*) fail "O caminho não pode ter quebra de linha." ;;
  /*) ;;
  *) fail "PREFIX precisa ser um caminho absoluto: $home_dir" ;;
esac
# Without symlinks, as /proc shows the programs that are running.
if [ -d "$home_dir" ]; then home_dir="$(cd -- "$home_dir" && pwd -P)"; fi

app_id="local.termo.Termo"
# The data of the engine is beside `app`, and is never touched.
install_root="$home_dir/.local/share/termo"
app_dir="$install_root/app"
launcher="$home_dir/.local/bin/termo"
desktop_file="$home_dir/.local/share/applications/$app_id.desktop"

# The file that marks an installation, and the line that marks the other files.
mark=".termo-install"
file_mark="# Installed by Termo (scripts/install-local.sh)"

is_marked_dir() {
  [ -d "$1" ] && [ ! -L "$1" ] && [ -f "$1/$mark" ]
}

is_marked_file() {
  [ -f "$1" ] && [ ! -L "$1" ] && grep -qxF -- "$file_mark" "$1"
}

# Removes a directory only if the installer made it.
remove_marked() {
  if is_marked_dir "$1"; then rm -rf -- "$1"; fi
}

# Lists the directories beside `app` with a name that the installer generates:
# `old` for replaced versions, `new` for copies that were not finished.
generated_dirs() {
  local dir pattern
  case "$1" in
    old) pattern='^app\.old\.[0-9]+$' ;;
    new) pattern='^app\.new\.[A-Za-z0-9]{6}$' ;;
  esac
  for dir in "$app_dir.$1".*; do
    if [[ "${dir##*/}" =~ $pattern ]] && [ -d "$dir" ] && [ ! -L "$dir" ]; then printf '%s\n' "$dir"; fi
  done
}

# Removes the copies left by an installation that was killed. Only with the lock.
remove_unfinished() {
  local dir
  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    remove_marked "$dir"
    # Killed before it was marked, when it was still empty.
    if [ -d "$dir" ]; then rmdir -- "$dir" 2>/dev/null || true; fi
  done <<<"$(generated_dirs new)"
}

# One installation or removal at a time. Held until the script ends, by the
# directory itself, so that no file is left.
take_lock() {
  exec {lock}<"$install_root"
  flock -n "$lock" || fail "Outra instalação do Termo está em andamento. Nada foi alterado."
}

# Refuses, before anything changes, to touch what the installer did not make.
check_destinations() {
  if { [ -e "$app_dir" ] || [ -L "$app_dir" ]; } && ! is_marked_dir "$app_dir"; then
    fail "$app_dir existe e não é uma instalação do Termo. Nada foi alterado."
  fi
  local file
  for file in "$launcher" "$desktop_file"; do
    if { [ -e "$file" ] || [ -L "$file" ]; } && ! is_marked_file "$file"; then
      fail "$file existe e não foi criado pelo instalador do Termo. Nada foi alterado."
    fi
  done
}

# Lists the programs from these directories that are running.
programs_from() {
  local exe target dir
  for exe in /proc/[0-9]*/exe; do
    target="$(readlink -- "$exe" 2>/dev/null)" || continue
    for dir in "$@"; do
      # Without symlinks, like the path of the program.
      [ -d "$dir" ] || continue
      dir="$(cd -- "$dir" && pwd -P)"
      case "$target" in "$dir"/*) printf '%s\n' "$target" ;; esac
    done
  done
}

in_use() {
  [ -n "$(programs_from "$@")" ]
}

# Whether the window is open. The engine alone does not count.
app_is_open() {
  local program
  while IFS= read -r program; do
    case "$program" in
      "" | */resources/bin/termod | */resources/bin/termod" (deleted)") ;;
      *) return 0 ;;
    esac
  done <<<"$(programs_from "$@")"
  return 1
}

# For inside single quotes in a shell script.
shell_quoted() {
  local quote="'" escaped="'\\''"
  printf '%s' "${1//$quote/$escaped}"
}

# A value of type string in a desktop entry: backslashes are escapes.
desktop_string() {
  printf '%s' "${1//\\/\\\\}"
}

# One quoted argument of Exec: first the quoting rule of Exec, then that of
# strings. Without `%`, which the installer refuses.
desktop_exec() {
  local value="$1" char
  for char in '\' '"' '`' '$'; do
    value="${value//"$char"/"\\$char"}"
  done
  printf '"%s"' "$(desktop_string "$value")"
}
