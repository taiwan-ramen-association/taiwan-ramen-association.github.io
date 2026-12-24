// 部署網站（Firebase Hosting）前先跑的檢查，設定在 firebase.json 的 hosting.predeploy；失敗就不會部署。
// 只讓 GitHub Action 部署：從自己電腦部署會連還沒提交、不進版控的檔案一起傳上去。
// 真的需要時（例如 Action 壞掉），在乾淨的 clone 裡先設 ALLOW_LOCAL_HOSTING_DEPLOY=1 再部署。
const { GITHUB_ACTIONS, ALLOW_LOCAL_HOSTING_DEPLOY } = process.env;

if (GITHUB_ACTIONS !== 'true' && ALLOW_LOCAL_HOSTING_DEPLOY !== '1') {
  console.error([
    '',
    '已擋下：不要從自己的電腦部署網站。',
    '  push 到 main 就會自動部署，不用另外下指令。',
    '  只要部署規則或函式，請加 --only，例如 --only firestore:rules。',
    '  真的要從這台部署：用乾淨的 clone，先設 ALLOW_LOCAL_HOSTING_DEPLOY=1。',
    '',
  ].join('\n'));
  process.exit(2);   // 不用 1：在 Windows 上部署工具會把 1 誤報成「找不到指令」
}
