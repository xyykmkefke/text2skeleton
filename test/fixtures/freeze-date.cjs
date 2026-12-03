// 测试预载：冻结 Date.now，让 CLI 的 run 目录名（t2s-<Date.now()>-<seed>）可预测，
// 便于在指定路径预置占位文件来构造写盘失败。
Date.now = () => 1700000000000;