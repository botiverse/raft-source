import { useIntl } from "react-intl";
import { Separator } from "@botiverse/raft-ui";
import type { Machine } from "../../store/machineStore";
import { machineDiskLowPresentation } from "../../utils/machineDiskPresentation";
import { liveDiskStatus, liveMemoryStatus } from "../../components/agentMigration/targetComputerInfo";
import SectionEyebrow from "../../components/ui/SectionEyebrow";
import { RackResource } from "./RackResource";

/**
 * The Computer page's Resources section: the disk and memory meters of the
 * computer's card in the Computers list, with the free and total sizes
 * written under each bar (#triage:#676). Runtime usage is not repeated here:
 * the page's runtime chips already open it. On the card's grid (its label
 * column grows past 76px only for a long label, e.g. ru "Оперативная память");
 * online only, as the card: an offline Computer reports neither.
 */
export function MachineResourcesSection({ machine, offline }: {
  machine: Machine;
  offline: boolean;
}) {
  const { formatMessage } = useIntl();
  if (offline) return null;
  const disk = liveDiskStatus(machine);
  const memory = liveMemoryStatus(machine);
  if (!disk && !memory) return null;
  const diskLow = machineDiskLowPresentation(machine, formatMessage) !== null;
  return (
    <>
      <div className="px-(--surface-inset) py-4" data-testid="machine-detail-resources">
        <SectionEyebrow as="div" className="mb-3">
          {formatMessage({ id: "machine.detail.resources" })}
        </SectionEyebrow>
        <div className="grid grid-cols-[minmax(76px,max-content)_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-2">
          <RackResource
            label={formatMessage({ id: "agent.migration.target.disk" })}
            kind="disk"
            status={disk}
            warn={diskLow}
            testId={`machine-detail-disk-${machine.id}`}
            layout="page"
          />
          <RackResource
            label={formatMessage({ id: "agent.migration.target.memory" })}
            kind="memory"
            status={memory}
            warn={false}
            testId={`machine-detail-memory-${machine.id}`}
            layout="page"
          />
        </div>
      </div>
      <Separator />
    </>
  );
}
