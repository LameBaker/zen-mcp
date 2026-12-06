// Точка входа под Node. Фильтр публичных адресов ставится до загрузки OAuth-провайдера:
// флаг CIMD тот проверяет уже при импорте.
import { installStrictPublicFetch } from "./public-fetch";

installStrictPublicFetch();
const { start } = await import("./http");
start();
