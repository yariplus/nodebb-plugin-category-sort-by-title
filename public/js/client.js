// Adds the A-Z and Z-A options to the sort menu of category pages.
// NodeBB's own click handler picks them up through `data-sort`.
$(window).on('action:ajaxify.end', function () {
  'use strict'

  if (!ajaxify.data || ajaxify.data.template.name !== 'category') return

  const $menu = $('[component="thread/sort"] ul.dropdown-menu')
  if (!$menu.length || $menu.find('[data-sort="a_z"]').length) return

  const current = ajaxify.data.sortOption

  // Lists with a tag or author filter can't be sorted by title, so the title
  // sorts wouldn't do anything there. NodeBB 4.9 looks for one in the menu if
  // the address still has it, and then marks none of the others as selected.
  // Taken as text: NodeBB would turn a tag named "false" into the value.
  const params = utils.params({ full: true })
  if (params.get('tag') || params.get('tag[]') || params.get('author')) {
    if (!$menu.find('.fa-check').length) {
      $menu.find('[data-sort] i').filter(function () {
        return $(this).closest('[data-sort]').attr('data-sort') === current
      }).addClass('fa-check')
    }
    return
  }

  require(['translator'], function (translator) {
    translator.translate('[[category-sort-by-title:a-z]]|[[category-sort-by-title:z-a]]', function (labels) {
      labels = labels.split('|')

      ;[['a_z', labels[0]], ['z_a', labels[1]]].forEach(function (sort) {
        const $item = $(
          '<li>' +
            '<a class="dropdown-item rounded-1 d-flex align-items-center gap-2" href="#" role="menuitem">' +
              '<span class="flex-grow-1"></span>' +
              '<i class="flex-shrink-0 fa fa-fw text-secondary"></i>' +
            '</a>' +
          '</li>'
        )
        $item.find('a').attr('data-sort', sort[0])
        $item.find('span').text(sort[1])
        $item.find('i').toggleClass('fa-check', current === sort[0])
        $menu.append($item)
      })
    })
  })
})
