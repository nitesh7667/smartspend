export function Pagination({ pagination, onPageChange }) {
  if (!pagination) return null;
  const { page = 1, totalPages = 1, total = 0, limit = 25 } = pagination;
  const safeTotalPages = Math.max(1, totalPages || 1);

  return (
    <div className="pagination-bar">
      <div>
        Showing page <strong>{page}</strong> of <strong>{safeTotalPages}</strong>{" "}
        (<span className="tabular">{total}</span> total · {limit}/page)
      </div>
      <div className="row-wrap">
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}
        >
          Previous
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={page >= safeTotalPages}
          onClick={() => onPageChange(page + 1)}
        >
          Next
        </button>
      </div>
    </div>
  );
}
