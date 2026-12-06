#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  cat >&2 <<'USAGE'
usage: export-google-doc.sh <google-doc-url-or-id> [out-dir]

例:
  export-google-doc.sh "https://docs.google.com/document/d/<ID>/edit" ./work/source
  export-google-doc.sh "<ID>" ./work/source

共有リンク（リンクを知っている全員が閲覧可）を前提にしています。
非公開の資料は、ブラウザや Drive コネクタで正規にアクセスしてください。
USAGE
  exit 2
fi

source_arg="$1"
out_dir="${2:-./work/source}"

doc_id="$(printf '%s' "$source_arg" | sed -E 's#.*/document/d/([^/?#]+).*#\1#')"
if [ "$doc_id" = "$source_arg" ]; then
  doc_id="$source_arg"
fi

case "$doc_id" in
  *[!A-Za-z0-9_-]* | "")
    echo "invalid Google Doc id: $doc_id" >&2
    exit 2
    ;;
esac

mkdir -p "$out_dir"

echo "doc id: $doc_id"
curl -fSL "https://docs.google.com/document/d/$doc_id/export?format=docx" \
  -o "$out_dir/doc.docx"
curl -fSL "https://docs.google.com/document/d/$doc_id/export?format=txt" \
  -o "$out_dir/doc.txt"

if command -v pandoc >/dev/null 2>&1; then
  pandoc "$out_dir/doc.docx" -f docx -t gfm \
    "--extract-media=$out_dir" \
    -o "$out_dir/doc.md"
  echo "md:   $out_dir/doc.md"
else
  echo "pandoc が見つかりません。docx / txt だけを保存しました。" >&2
fi

echo "docx: $out_dir/doc.docx"
echo "txt:  $out_dir/doc.txt"
