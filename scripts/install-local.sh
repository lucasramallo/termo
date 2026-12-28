#!/usr/bin/env bash
# Installs the packaged app for the current user, without sudo. Also updates it.
#
#   cd app && npm run dist && cd .. && scripts/install-local.sh
#
# PREFIX replaces the home directory, for tests.
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
. ./local-paths.sh
repo="$(cd .. && pwd -P)"
source_dir="$repo/app/dist/linux-unpacked"

for file in "$source_dir/termo" "$source_dir/resources/bin/termod" "$source_dir/resources/app.asar"; do
  [ -f "$file" ] || fail "Pacote não encontrado ($file). Rode antes: cd app && npm run dist"
done
# GNOME does not open a desktop entry whose program has `%` in its path.
case "$home_dir" in *%*) fail "O caminho não pode ter %: $home_dir" ;; esac
check_destinations

mkdir -p -- "$(dirname -- "$install_root")" "$(dirname -- "$launcher")" "$(dirname -- "$desktop_file")"
# Private, as the engine makes it for its data.
[ -d "$install_root" ] || mkdir -m 700 -- "$install_root"
take_lock
remove_unfinished

# Copied beside the installation and swapped by renaming: a copy that fails
# leaves the old version as it was.
new_dir="$(mktemp -d -- "$app_dir.new.XXXXXX")"
touch -- "$new_dir/$mark"
old_dir="$app_dir.old.$$"
temporary=()
cleanup() {
  # Put the old version back if the swap stopped half way.
  if [ ! -e "$app_dir" ] && [ -d "$old_dir" ]; then mv -T -- "$old_dir" "$app_dir"; fi
  remove_marked "$new_dir"
  if [ "${#temporary[@]}" -gt 0 ]; then rm -f -- "${temporary[@]}"; fi
}
trap cleanup EXIT

cp -a -- "$source_dir/." "$new_dir/"
cp -- "$repo/app/build/icon.svg" "$new_dir/termo.svg"
chmod 755 -- "$new_dir"

# `-T`, or a directory in the way would take the other one inside.
updated=no
if [ -e "$app_dir" ]; then
  [ ! -e "$old_dir" ] || fail "Já existe: $old_dir"
  mv -T -- "$app_dir" "$old_dir"
  updated=yes
fi
mv -T -- "$new_dir" "$app_dir"

# Written aside and renamed, so that they are never half written.
temporary+=("$launcher.tmp.$$")
{
  printf '#!/bin/sh\n%s\n' "$file_mark"
  printf "exec '%s' \"\$@\"\n" "$(shell_quoted "$app_dir/termo")"
} >"$launcher.tmp.$$"
chmod 755 -- "$launcher.tmp.$$"
mv -f -- "$launcher.tmp.$$" "$launcher"

temporary+=("$desktop_file.tmp.$$")
cat >"$desktop_file.tmp.$$" <<DESKTOP
$file_mark
[Desktop Entry]
Type=Application
Name=Termo
Comment=Terminal para trabalhar com agents
Exec=$(desktop_exec "$app_dir/termo")
Icon=$(desktop_string "$app_dir/termo.svg")
Terminal=false
Categories=System;TerminalEmulator;
StartupNotify=true
StartupWMClass=$app_id
DESKTOP
chmod 644 -- "$desktop_file.tmp.$$"
mv -f -- "$desktop_file.tmp.$$" "$desktop_file"

# Old versions, this one and any left by earlier updates. One that is still
# running keeps its files until a later installation.
old_in_use=no
while IFS= read -r old; do
  [ -n "$old" ] || continue
  if in_use "$old"; then old_in_use=yes; else remove_marked "$old"; fi
done <<<"$(generated_dirs old)"

if [ "$updated" = yes ]; then
  echo "Termo atualizado em $app_dir"
  echo "Se o Termo estiver aberto, clique em Reiniciar para atualizar, no rodapé da lateral. Se o botão não aparecer, feche a janela e abra de novo."
else
  echo "Termo instalado em $app_dir"
  echo "Abra pelo menu de aplicativos ou com: $launcher"
fi
if [ "$old_in_use" = yes ]; then
  echo "A versão anterior ainda está em execução. As sessões abertas continuam nela até a atualização."
fi
