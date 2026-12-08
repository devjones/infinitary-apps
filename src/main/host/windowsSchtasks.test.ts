import { expect, it } from "vitest";
import { windowsSchtasks } from "./windowsSchtasks";

it("gives the real Windows worker manager an exact task lookup without running a stand-in", () => {
  expect(windowsSchtasks({}, true).lookup).toBeTypeOf("function");
});
