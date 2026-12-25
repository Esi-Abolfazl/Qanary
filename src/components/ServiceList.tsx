import type { ListStatus } from "../types";
import { ServiceRow, type RowInfo } from "./ServiceRow";
import { Icon } from "./Icon";
import { useCollapsible } from "./useCollapsible";
import { useHoverScroll } from "./useHoverScroll";
import { useMenu } from "./useMenu";
import type { GripProps } from "../App";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";

// Thin sortable shell for service-level drag. Only mounted inside the inner DndContext
// (when reorderMode). Calls useSortable and passes grip props to ServiceRow.
function SortableRow({
  s,
  info,
  onRemove,
  onEdit,
}: {
  s: ListStatus["services"][number];
  info: RowInfo;
  onRemove: () => Promise<unknown>;
  onEdit: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition } = useSortable({ id: s.id });
  const sortStyle = { transform: CSS.Translate.toString(transform), transition };
  return (
    <ServiceRow
      status={s}
      info={info}
      onRemove={onRemove}
      onEdit={onEdit}
      sortRef={setNodeRef}
      sortStyle={sortStyle}
      gripListeners={listeners}
      gripAttributes={attributes}
    />
  );
}

export function ServiceList({
  list,
  rowInfo,
  reorderMode,
  onReorderServices,
  onRemoveService,
  onDeleteList,
  onEditList,
  onAddService,
  onEditService,
  onCheckService,
  onCheckList,
  onToggleCollapse,
  onEditOrder,
  // Optional sortable props passed from SortableListItem in App.tsx (list-level drag).
  sortRef,
  sortStyle,
  gripListeners,
  gripAttributes,
}: {
  list: ListStatus;
  rowInfo: RowInfo;
  reorderMode: boolean;
  onReorderServices: (listId: string, newIds: string[]) => void;
  onRemoveService: (listId: string, serviceId: string) => Promise<unknown>;
  /** Ask first: App opens the confirmation. */
  onDeleteList: (list: ListStatus) => void;
  onEditList: (listId: string, name: string, icon: string, critical: boolean) => void;
  onAddService: (listId: string, listName: string) => void;
  onEditService: (listId: string, serviceId: string) => void;
  onCheckService: (listId: string, serviceId: string, endpointId?: string) => void;
  onCheckList: (listId: string) => void;
  onToggleCollapse: (listId: string, collapsed: boolean) => void;
  onEditOrder: () => void;
} & Partial<GripProps>) {
  // "All unreachable" replaces the count when the whole list is down. Blocked counts as up (ADR-0035).
  const allDown = list.all_down && list.services.length > 0;
  const critDown = list.critical && allDown;
  const upCount = list.services.filter((s) => s.state !== "down").length;
  const menu = useMenu();
  // Read from the snapshot, never copied into local state: a remount (entering/leaving reorder
  // mode) would reset a copy to a stale value.
  const collapsed = list.collapsed;
  const { mounted: bodyMounted, anim: bodyAnim } = useCollapsible(!collapsed);
  const nameScroll = useHoverScroll<HTMLElement>();
  // Every service is already being checked: another click on the list name would only queue
  // the same probes again.
  const allChecking =
    list.services.length > 0 &&
    list.services.every((s) => s.endpoints.length > 0 && s.endpoints.every((e) => e.state === "checking"));

  // Inner service-level drag.
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  function handleToggleCollapse() {
    onToggleCollapse(list.id, !collapsed);
  }

  function handleServiceDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = list.services.findIndex((s) => s.id === active.id);
    const newIndex = list.services.findIndex((s) => s.id === over.id);
    const reordered = arrayMove(list.services, oldIndex, newIndex);
    onReorderServices(list.id, reordered.map((s) => s.id));
  }

  const serviceRows = reorderMode ? (
    <DndContext sensors={sensors} onDragEnd={handleServiceDragEnd}>
      <SortableContext
        items={list.services.map((s) => s.id)}
        strategy={verticalListSortingStrategy}
      >
        {list.services.map((s) => (
          <SortableRow
            key={s.id}
            s={s}
            info={rowInfo}
            onRemove={() => onRemoveService(list.id, s.id)}
            onEdit={() => onEditService(list.id, s.id)}
          />
        ))}
        {list.services.length === 0 && (
          <li className="empty">No services yet</li>
        )}
      </SortableContext>
    </DndContext>
  ) : (
    <>
      {list.services.map((s) => (
        <ServiceRow
          key={s.id}
          status={s}
          info={rowInfo}
          onRemove={() => onRemoveService(list.id, s.id)}
          onEdit={() => onEditService(list.id, s.id)}
          onCheck={(endpointId) => onCheckService(list.id, s.id, endpointId)}
        />
      ))}
      {list.services.length === 0 && (
        <li className="empty">No services yet</li>
      )}
    </>
  );

  return (
    <section
      className={`list${reorderMode ? " list-reorder" : ""}${collapsed ? " list-collapsed" : ""}`}
      ref={sortRef}
      style={sortStyle}
    >
      <div className="list-head">
        {/* Grip handle: visible only in reorder mode, owns the drag listeners for list-level drag. */}
        {reorderMode && (
          <button
            className="list-grip-btn"
            {...gripListeners}
            {...gripAttributes}
            title="Drag to reorder"
          >
            <Icon name="grip" size={14} />
          </button>
        )}
        {/* One gray frame for every list. Fully down it tints red; a Critical list's turns solid and pulses. */}
        <span
          className={`list-name${reorderMode ? "" : " list-name-check"}${allDown ? " list-name-down" : ""}${critDown ? " list-name-alarm" : ""}`}
          onMouseEnter={nameScroll.onMouseEnter}
          onMouseLeave={nameScroll.onMouseLeave}
          // The whole chip is the target; the button inside is what keyboard users reach (its
          // Enter/Space click bubbles up to here).
          onClick={reorderMode || allChecking ? undefined : () => onCheckList(list.id)}
        >
          {list.icon && <span className="list-name-icon">{list.icon}</span>}
          {/* A long name is cut with an ellipsis; hovering scrolls it to its end. */}
          <h2
            className="list-name-text"
            title={reorderMode ? list.name : `${list.name}\nCheck the whole list now`}
          >
            {/* The inner element is what is clipped and scrolled on hover (see .list-name-btn). */}
            {reorderMode ? (
              <span className="list-name-clip" dir="auto" ref={nameScroll.ref as React.Ref<HTMLSpanElement>}>
                <span>{list.name}</span>
              </span>
            ) : (
              <button
                type="button"
                className="list-name-btn"
                dir="auto"
                ref={nameScroll.ref as React.Ref<HTMLButtonElement>}
              >
                {/* The text run: this is what the hover glide moves (see useHoverScroll). */}
                <span>{list.name}</span>
              </button>
            )}
          </h2>
          {/* Critical is a setting, not a problem: a green mark in the chip until the list is down. */}
          {list.critical && (
            <span
              className="list-name-crit"
              role="img"
              aria-label={critDown ? "Critical list is down" : "Critical list"}
              title={critDown ? "Critical list is down" : "Critical list"}
            >
              <Icon name={critDown ? "shield" : "shieldPlain"} size={13} />
            </span>
          )}
        </span>
        {allDown ? (
          <small className="list-count list-count-down" title="Every service in this list is unreachable">
            <span className="list-count-full">All unreachable</span>
            <span className="list-count-short">All down</span>
          </small>
        ) : (
          <small
            className="list-count"
            title={allChecking ? "Services in this list" : "Services not down. Blocked ones are counted."}
          >
            {allChecking ? list.services.length : `${upCount}/${list.services.length}`}
          </small>
        )}
        {!reorderMode && (
          <button
            className="list-menu-btn"
            onClick={() => onAddService(list.id, list.name)}
            title="Add service"
          >
            <Icon name="plus" />
          </button>
        )}
        {!reorderMode && (
          <div className="list-menu-wrap" ref={menu.wrapRef}>
            <button
              ref={menu.buttonRef}
              className="list-menu-btn"
              data-list-menu={list.id}
              onClick={menu.toggle}
              title="List options"
              aria-label={`Options for ${list.name}`}
              aria-expanded={menu.open}
            >
              <Icon name="ellipsisHorizontal" />
            </button>
            {menu.open && (
              <div className={`list-dropdown${menu.up ? " list-dropdown-up" : ""}`}>
                <button
                  className="list-dropdown-item"
                  onClick={() =>
                    menu.choose(() => onEditList(list.id, list.name, list.icon, list.critical))
                  }
                >
                  <Icon name="edit" size={15} />
                  Edit
                </button>
                <button
                  className="list-dropdown-item"
                  onClick={() => menu.choose(onEditOrder)}
                >
                  <Icon name="order" size={15} />
                  Edit order
                </button>
                <button
                  className="list-dropdown-item list-dropdown-delete"
                  onClick={() => menu.choose(() => onDeleteList(list))}
                >
                  <Icon name="trash" size={15} />
                  Delete
                </button>
              </div>
            )}
          </div>
        )}
        <button
          className="list-menu-btn list-chevron-btn"
          onClick={handleToggleCollapse}
          title={collapsed ? "Expand" : "Collapse"}
          aria-expanded={!collapsed}
        >
          <Icon name="chevronDown" size={16} strokeWidth={2.7} />
        </button>
      </div>

      {bodyMounted && (
        <div className="collapsible" data-anim={bodyAnim}>
          <div className="collapsible-in">
            <ul className="rows">{serviceRows}</ul>
          </div>
        </div>
      )}
    </section>
  );
}
