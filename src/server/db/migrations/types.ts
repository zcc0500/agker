/** 迁移的公共类型：新增迁移只需实现这个接口。 */
export interface Migration {
  /** 稳定 id，一旦发布不得修改（参与 checksum 校验）。 */
  id: string;
  /** 给运维/诊断页看的一句话说明。 */
  description: string;
  /** 前进 SQL；可包含多条语句。 */
  up: string;
  /** 回滚 SQL：只撤销 up 引入的对象。 */
  down: string;
}
