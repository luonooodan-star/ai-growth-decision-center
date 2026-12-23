#!/bin/zsh
set -euo pipefail
unsetopt xtrace
cd "${0:A:h:h:h}"
umask 077
read -rs 'meta_secret?请粘贴 Meta 系统用户 Token 并回车（输入隐藏）: '
print
print -rn -- "$meta_secret" | node scripts/company-mac/save-meta-system.mjs
unset meta_secret
