#!/usr/bin/env bash
# Medicao diaria (cron local): puxa a pasta do dia do bot e roda so o leitor de regras.
# Sem IA, sem banco, sem custo. Uso: medir_diario_v0.sh [AAAA-MM-DD]  (padrao: hoje, fuso SP)
set -euo pipefail
DIA="${1:-$(TZ=America/Sao_Paulo date +%F)}"
ORIGEM="pitsquad@192.168.15.21:whatsapp-agent/deploy/volumes/fornecedores/${DIA}/"
BASE="$HOME/OpenBot/Shared/external-calc-real-lists"
DESTINO="$BASE/wpp-${DIA}"
RELATORIO="$BASE/medicao/${DIA}.md"
AQUI="$(cd "$(dirname "$0")" && pwd)"

mkdir -p "$DESTINO" "$BASE/medicao"
chmod 700 "$BASE"
# So o .json traz o texto; a midia (jpg/bin) fica no bot e nao ocupa disco aqui.
rsync -a -e "ssh -i $HOME/.ssh/pitsquad_srv -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=10" --include='*.json' --exclude='*' "$ORIGEM" "$DESTINO/"
node "$AQUI/medir_listas_reais_v0.js" "$DESTINO" "$RELATORIO"
echo "relatorio: $RELATORIO"
