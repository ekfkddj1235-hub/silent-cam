#!/usr/bin/env bash
# 저장소(ekfkddj1235-hub/silent-cam)가 생긴 뒤 한 번 실행하면 배포까지 끝납니다.
#   ./deploy.sh
# main · gh-pages 두 브랜치를 올리고, GitHub Pages 활성화를 시도한 뒤 주소를 확인합니다.
set -euo pipefail
cd "$(dirname "$0")"

REPO="ekfkddj1235-hub/silent-cam"
URL="https://ekfkddj1235-hub.github.io/silent-cam/"

if ! git ls-remote "https://github.com/$REPO.git" >/dev/null 2>&1; then
  echo "저장소가 아직 없습니다. https://github.com/new?name=silent-cam&visibility=public 에서 만든 뒤 다시 실행해 주세요." >&2
  exit 1
fi

git remote get-url origin >/dev/null 2>&1 || git remote add origin "https://github.com/$REPO.git"
git push -u origin main

git checkout -B gh-pages main
git push -u origin gh-pages
git checkout main

# Pages 활성화 (권한이 없으면 Settings에서 직접 설정)
gh api -X POST "repos/$REPO/pages" -f "source[branch]=gh-pages" -f "source[path]=/" >/dev/null 2>&1 \
  || gh api -X PUT "repos/$REPO/pages" -f "source[branch]=gh-pages" -f "source[path]=/" >/dev/null 2>&1 \
  || echo "Pages 자동 활성화는 권한이 없어 건너뜁니다. Settings → Pages → Branch: gh-pages 로 설정해 주세요."

echo -n "확인 중: "
for i in $(seq 1 20); do
  code=$(curl -s -o /dev/null -w "%{http_code}" "$URL" || true)
  if [ "$code" = "200" ]; then echo "$URL → 200 OK"; exit 0; fi
  sleep 15
done
echo "아직 200이 아닙니다($code). Pages 빌드에 몇 분 더 걸릴 수 있어요: $URL"
