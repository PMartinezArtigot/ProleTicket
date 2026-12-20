const options = [
  [1, "Assistance entering the venue"],
  [2, "Mobility assistance"],
  [4, "Escort to assigned seating"],
  [8, "Wayfinding and orientation"],
  [16, "Communication support"],
  [32, "Accessible facility guidance"],
  [64, "Assistance leaving the venue"],
] as const;
export default function ResaleAssistance({
  value,
  onChange,
  disabled,
}: {
  value: number[];
  onChange: (value: number[]) => void;
  disabled: boolean;
}) {
  return (
    <fieldset disabled={disabled} className="ptrb-field">
      <legend>Optional accessibility assistance — free</legend>
      <p>
        Select the operational support you need. No medical details are
        required. These choices are private and pending until verified ownership
        transfer.
      </p>
      {options.map(([bit, label]) => (
        <label key={bit} className="ptrb-choice">
          <input
            type="checkbox"
            checked={value.includes(bit)}
            onChange={(e) =>
              onChange(
                e.target.checked
                  ? [...value, bit]
                  : value.filter((n) => n !== bit),
              )
            }
          />
          {label}
        </label>
      ))}
    </fieldset>
  );
}
