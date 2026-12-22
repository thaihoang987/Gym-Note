# Hình người nhóm cơ

- `build-flat.mjs` tạo `body2d.json` (hình phẳng) từ `src/bodyHighlighterPaths.js`:
  `node scripts/body/build-flat.mjs maleFront,maleBack,femaleFront,femaleBack`, rồi chép sang `src/upgrade/body2d.json`.
- `pack-3d.mjs` giảm và đóng gói Écorché (CC BY-SA 4.0) thành `public/body3d.json`.
  Cần `dl/ecorche.meshopt.glb` từ https://github.com/Charleeh/ecorche và các gói
  `@gltf-transform/core`, `@gltf-transform/extensions`, `meshoptimizer`, `playwright`, `three`.
