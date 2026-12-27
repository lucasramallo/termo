#!/usr/bin/env bash
# Removes what `install-local.sh` created. Projects, layout and logs stay.
#
# PREFIX replaces the home directory, for tests.
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
. ./local-paths.sh

if { [ -e "$app_dir" ] || [ -L "$app_dir" ]; } && ! is_marked_dir "$app_dir"; then
  fail "$app_dir existe e não é uma instalação do Termo. Nada foi alterado."
fi

if [ -d "$install_root" ]; then take_lock; fi
mapfile -t dirs <<<"$app_dir"$'\n'"$(generated_dirs old)"
if app_is_open "${dirs[@]}"; then
  fail "O Termo está aberto. Feche a janela e rode de novo. Nada foi alterado."
fi

found=no
for file in "$launcher" "$desktop_file"; do
  if is_marked_file "$file"; then
    rm -f -- "$file"
    found=yes
  elif [ -e "$file" ] || [ -L "$file" ]; then
    echo "Mantido, não foi criado pelo instalador do Termo: $file"
  fi
done
for dir in "${dirs[@]}"; do
  if is_marked_dir "$dir"; then
    remove_marked "$dir"
    found=yes
  fi
done
remove_unfinished

if [ "$found" = yes ]; then
  echo "Termo desinstalado."
else
  echo "Não há instalação do Termo em $home_dir."
fi

if [ -n "${PREFIX:-}" ]; then
  data="$install_root"
  config="$home_dir/.config/Termo"
else
  data="${XDG_DATA_HOME:-$home_dir/.local/share}/termo"
  config="${XDG_CONFIG_HOME:-$home_dir/.config}/Termo"
fi
echo "Os dados continuam no disco: projetos e log do motor em $data, disposição dos painéis em $config."
echo "Um motor em execução continua com as sessões dele. Para encerrar: pkill -x termod"
